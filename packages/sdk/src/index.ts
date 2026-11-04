import { randomUUID } from 'node:crypto';
import { mkdirSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { configSchema, providerProfileSchema, budgetSchema, type CarlsConfig, type CarlsEvent, type Mode, type ProfileName, type ProviderProfile, type Run, type ValidationConfig } from '@carls/contracts';
import { AgentEngine } from '@carls/core';
import { createPolicy, sha256, PRESETS, HARD_DENY, SENSITIVE_CONFIG, PRESET_VERSION } from '@carls/policy';
import { OpenAIChatProvider, UnconfiguredProvider, credentialFor, type ModelProvider } from '@carls/providers';
import { BubblewrapBackend, pathIsInside } from '@carls/sandbox';
import { Database, Repository } from '@carls/storage';

export interface StartOptions { workspace: string; objective: string; mode?: Mode; profile?: ProfileName; budget?: Partial<Pick<Run['budget'], 'maxTurns' | 'maxToolCalls' | 'maxDurationMs' | 'maxReportedTokens'>> }
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string { return join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'carls'); }
export function loadConfig(workspace: string, explicitPath?: string, env: NodeJS.ProcessEnv = process.env): CarlsConfig {
  const path = explicitPath ?? env.CARLS_CONFIG;
  let value: Record<string, unknown> = { schemaVersion: 1, provider: { model: env.CARLS_MODEL ?? '' } };
  if (path) {
    if (!isAbsolute(path)) throw new Error('Config path must be absolute and operator-owned');
    const real = realpathSync(path);
    if (pathIsInside(workspace, real)) throw new Error('Refusing to load control-plane config from the target workspace');
    const stat = lstatSync(real);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) throw new Error('Config must be a non-hardlinked regular file owned by the operator and not group/world writable');
    const parsed: unknown = JSON.parse(readFileSync(real, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Config must be a JSON object');
    value = { ...parsed };
  }
  const base = configSchema.parse(value);
  const provider = { ...base.provider };
  if (env.CARLS_MODEL) provider.model = env.CARLS_MODEL;
  if (env.CARLS_BASE_URL) provider.baseUrl = env.CARLS_BASE_URL;
  if (env.CARLS_API_KEY_ENV) provider.apiKeyEnv = env.CARLS_API_KEY_ENV;
  const config = configSchema.parse({ ...base, provider });
  if (config.validation) {
    const real = realpathSync(config.validation.executable);
    if (pathIsInside(workspace, real)) throw new Error('Validation executable must live outside target workspace');
    for (const root of config.validation.runtimeRoots) {
      const realRoot = realpathSync(root);
      if (pathIsInside(workspace, realRoot) || pathIsInside(realRoot, homedir()) || realRoot === homedir() || ['/', '/etc', '/root', '/run', '/var', '/tmp', '/home', '/Users'].includes(realRoot) || /\/(?:\.ssh|\.aws|\.gnupg|\.config|\.netrc)(?:\/|$)/.test(realRoot)) throw new Error('Validation runtime root is outside permitted scope');
    }
  }
  return config;
}
export function resolveProfile(config: CarlsConfig, name: ProfileName = 'balanced'): ProviderProfile {
  if (name === 'vision' || name === 'local-private') throw new Error(`Profile ${name} is not implemented in phase 1`);
  const merged = { ...config.provider, ...config.profiles[name] };
  return providerProfileSchema.parse({ id: name, adapter: 'openai-chat-completions', baseUrl: merged.baseUrl, model: merged.model, apiKeyEnv: merged.apiKeyEnv, maxOutputTokens: merged.maxOutputTokens, contextWindow: merged.contextWindow, capabilities: { text: true, toolCalling: true, streaming: true, toolStreaming: true, vision: false, structuredOutput: false, nativeTools: false, computerUse: false }, privacy: 'operator-configured-remote' });
}
export class CarlsClient {
  readonly repository: Repository;
  readonly engine: AgentEngine;
  readonly config: CarlsConfig;
  readonly workspace: string;
  readonly provider: ModelProvider;
  readonly activeProfile: ProviderProfile;
  private constructor(workspace: string, stateDir: string, config: CarlsConfig, profile: ProviderProfile, provider: ModelProvider, secretValues: string[], leaseMs?: number) {
    this.workspace = workspace; this.config = config; this.provider = provider; this.activeProfile = profile;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const state = realpathSync(stateDir);
    if (pathIsInside(workspace, state) || pathIsInside(state, workspace)) throw new Error('Engine state and target workspace must be disjoint');
    if (config.validation) for (const root of config.validation.runtimeRoots) { const real = realpathSync(root); if (pathIsInside(state, real) || pathIsInside(real, state)) throw new Error('Runtime roots must not expose engine state'); }
    this.repository = new Repository(new Database(state));
    this.engine = new AgentEngine(this.repository, { provider, sandbox: new BubblewrapBackend(), secretValues, ...(leaseMs === undefined ? {} : { leaseMs }) });
  }
  static open(options: { workspace: string; stateDir?: string; configPath?: string; profile?: ProfileName; env?: NodeJS.ProcessEnv; provider?: ModelProvider; leaseMs?: number; allowUnconfiguredProvider?: boolean }): CarlsClient {
    const workspace = realpathSync(resolve(options.workspace));
    if (workspace === '/' || workspace === homedir()) throw new Error('Select a project directory, not filesystem root or HOME');
    const env = options.env ?? process.env;
    const config = loadConfig(workspace, options.configPath, env);
    const profile = resolveProfile(config, options.profile);
    const stateDir = resolve(options.stateDir ?? defaultStateDir(env));
    // State directory may not exist yet. Compare resolved parents before creation.
    // Isolation is verified, never assumed. A host that cannot isolate must still
    // be usable for read-only analysis and for inspecting/approving existing runs,
    // so opening the client does NOT fail. Validation is refused at execution time
    // instead: `sandbox.run` re-probes and returns a failure, and no unsandboxed
    // fallback exists. `doctor` reports the real capability.
    if (config.validation) {
      const backend = new BubblewrapBackend();
      try { backend.probe(); }
      catch (error) { process.stderr.write(`[carls] validation unavailable: ${error instanceof Error ? error.message : String(error)}\n`); }
      for (const root of config.validation.runtimeRoots) if (pathIsInside(realpathSync(root), stateDir)) throw new Error('Runtime root contains engine state');
    }
    let provider = options.provider;
    if (!provider) {
      try { provider = new OpenAIChatProvider(profile, credentialFor(profile, env), undefined, config.limits.providerTimeoutMs); }
      catch (error) {
        // The daemon must start without credentials so status/approvals work.
        // Any model call then fails with this recorded reason.
        if (options.allowUnconfiguredProvider !== true) throw error;
        provider = new UnconfiguredProvider(profile, error instanceof Error ? error.message : String(error));
      }
    }
    const key = env[profile.apiKeyEnv] ?? (profile.apiKeyEnv === 'CARLS_API_KEY' ? env.OPENAI_API_KEY : undefined);
    return new CarlsClient(workspace, stateDir, config, profile, provider, key ? [key] : [], options.leaseMs);
  }
  start(options: StartOptions): Run {
    const profile = options.profile ? resolveProfile(this.config, options.profile) : this.engineOptionsProfile();
    if (profile.adapter !== this.provider.id || profile.model !== this.engineOptionsProfile().model || profile.baseUrl !== this.engineOptionsProfile().baseUrl) throw new Error('Open a client for the requested profile; provider switching inside an existing client is not enabled');
    if ((this.engine.options.secretValues ?? []).some(secret => secret.length >= 6 && options.objective.includes(secret))) throw new Error('Objective contains the configured credential; refusing to persist it');
    if (!options.objective.trim() || options.objective.length > 20_000) throw new Error('Objective must contain 1–20,000 characters');
    const root = realpathSync(options.workspace);
    if (root !== this.workspace) throw new Error('Open a separate client for another workspace');
    const id = randomUUID(); const now = new Date().toISOString(); const workspaceId = `ws_${sha256(root).slice(0, 24)}`;
    const policyId = `policy_${sha256(JSON.stringify({ workspaceId, mode: options.mode ?? 'ask', presetVersion: PRESET_VERSION, presets: PRESETS, hardDeny: HARD_DENY, sensitive: SENSITIVE_CONFIG, deny: this.config.policy.denyPaths, ask: this.config.policy.askPaths })).slice(0, 32)}`;
    const policy = createPolicy(policyId, workspaceId, options.mode ?? 'ask', this.config.policy.denyPaths, this.config.policy.askPaths);
    const budget = { maxTurns: options.budget?.maxTurns ?? this.config.limits.maxTurns, maxToolCalls: options.budget?.maxToolCalls ?? this.config.limits.maxToolCalls, maxDurationMs: options.budget?.maxDurationMs ?? this.config.limits.maxDurationMs, maxReportedTokens: options.budget?.maxReportedTokens ?? this.config.limits.maxReportedTokens, usedTurns: 0, usedToolCalls: 0, reportedInputTokens: null, reportedOutputTokens: null, estimatedCostUsd: null };
    budgetSchema.parse(budget);
    const run: Run = { id, workspaceId, sessionId: randomUUID(), taskId: randomUUID(), agentId: randomUUID(), objective: options.objective, state: 'queued', mode: options.mode ?? 'ask', profile, policyRevisionId: policy.id, validation: this.config.validation, budget, createdAt: now, updatedAt: now, startedAt: null, finishedAt: null, blockReason: null, controlRequest: null };
    this.engine.createRun({ workspace: root, objective: options.objective, run, policy });
    return this.repository.run(id);
  }
  private engineOptionsProfile(): ProviderProfile {
    return this.activeProfile;
  }
  async run(options: StartOptions): Promise<Run> { const run = this.start(options); return this.engine.execute(run.id); }
  async resume(runId: string): Promise<Run> {
    const run = this.repository.run(runId);
    if (this.repository.workspaceRoot(run.workspaceId) !== this.workspace) throw new Error('Resume from the original workspace');
    if (JSON.stringify(run.validation) !== JSON.stringify(this.config.validation)) throw new Error('Operator validation config changed; original run config is pinned. Use the original config or review/cancel.');
    if (run.profile.model !== this.engineOptionsProfile().model || run.profile.baseUrl !== this.engineOptionsProfile().baseUrl || run.profile.apiKeyEnv !== this.engineOptionsProfile().apiKeyEnv) throw new Error('Provider profile changed; open with the persisted model/endpoint/profile');
    return this.engine.execute(runId);
  }
  events(runId: string, after = 0, signal?: AbortSignal): AsyncGenerator<CarlsEvent> { return this.repository.events.stream(runId, after, signal); }
  status(runId?: string): Run | Run[] { return runId ? this.repository.run(runId) : this.repository.runs(); }
  close(): void { this.repository.close(); }
}
export type { CarlsConfig, CarlsEvent, Run, ValidationConfig };
export { AgentEngine } from '@carls/core';
export { OpenAIChatProvider, UnconfiguredProvider, ProviderRegistry, credentialFor } from '@carls/providers';
export { BubblewrapBackend } from '@carls/sandbox';
export { Database, Repository } from '@carls/storage';
