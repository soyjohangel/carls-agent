#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { CarlsClient, defaultStateDir, loadConfig, resolveProfile, OpenAIChatProvider, credentialFor } from '@carls/sdk';
import { Database, Repository } from '@carls/storage';
import { AgentEngine, safeError } from '@carls/core';
import { BubblewrapBackend } from '@carls/sandbox';
import { parsePalette, terminalTokens } from '@carls/design';
import { jsonSchemaForConfig, jsonSchemaForTools, type CarlsEvent, type Mode, type ProfileName, type Run } from '@carls/contracts';
import type { ModelProvider } from '@carls/providers';
import { sanitizeTerminal, TerminalDisplay } from '@carls/tools';

const HELP = `CARLS Agent · phase 1 · foreground engineering runtime
Usage:
  carls run <objective> --workspace <dir> [--mode ask|accept-edits] [--profile balanced]
  carls resume <run-id> --workspace <dir>
  carls status [run-id]                 carls events <run-id> [--after N] [--follow]
  carls approvals [--all]               carls approve <approval-id> [--scope once|run|workspace]
  carls deny <approval-id> [--reason text]
  carls pause <run-id>                   carls cancel <run-id>
  carls artifacts <run-id>               carls artifact <artifact-id>
  carls providers                       carls models
  carls doctor                          carls schema [config|tools]
Options:
  --workspace DIR       Target checkout (default: current directory)
  --state-dir DIR       Engine-owned SQLite/artifacts (default: XDG state)
  --config FILE         Operator-owned JSON outside target workspace
  --profile NAME        fast | balanced | deep
  --mode MODE           ask (default) | accept-edits
  --budget N            Maximum reported input+output tokens
  --max-turns N         Maximum model turns
  --scope SCOPE         Approval scope: once (default), run, workspace
  --ttl-minutes N       Approval lifetime, 1–1440 minutes (default 15)
  --json                Stable NDJSON events / JSON results
  --no-color            Disable color (NO_COLOR also respected)
  --non-interactive     Persist approvals; never read invisible stdin
  --reason TEXT         Optional approval explanation
  --after N             Event sequence cursor
  --follow              Keep reading events until cancelled
  --all                 Include resolved approvals
No daemon, shell tool, web panel, TUI, MCP or detached mode is advertised in phase 1.
Credentials and model are configured through environment/operator config; see .env.example.
`;
const options = {
  workspace: { type: 'string' as const }, 'state-dir': { type: 'string' as const }, config: { type: 'string' as const },
  profile: { type: 'string' as const }, mode: { type: 'string' as const }, budget: { type: 'string' as const },
  'max-turns': { type: 'string' as const }, scope: { type: 'string' as const }, 'ttl-minutes': { type: 'string' as const },
  json: { type: 'boolean' as const, default: false }, 'no-color': { type: 'boolean' as const, default: false },
  'non-interactive': { type: 'boolean' as const, default: false }, reason: { type: 'string' as const },
  after: { type: 'string' as const }, follow: { type: 'boolean' as const, default: false }, all: { type: 'boolean' as const, default: false },
  help: { type: 'boolean' as const, default: false }, version: { type: 'boolean' as const, default: false }
};
export interface CliIo { stdout: (text: string) => void; stderr: (text: string) => void; stdin?: NodeJS.ReadStream; stdoutIsTTY?: boolean }
export interface CliTestDependencies { provider: ModelProvider }
const positive = (value: string | undefined, name: string): number | undefined => { if (value === undefined) return undefined; const n = Number(value); if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`); return n; };
const actor = (): string => `local-user:${process.getuid?.() ?? 'unknown'}`;
const eventLine = (event: CarlsEvent): string => JSON.stringify(event);
function printEvent(event: CarlsEvent, json: boolean, color: ReturnType<typeof terminalTokens>, display: TerminalDisplay, write: (text: string) => void): void {
  if (json) { write(eventLine(event) + '\n'); return; }
  const p = event.payload;
  if (event.type === 'message.delta' && 'text' in p) write(display.feed(p.text));
  else if (event.type === 'run.created') write(color.accent(`CARLS · run ${event.runId}\n`));
  else if (event.type === 'tool.proposed' && 'invocation' in p) write(color.muted(`\nPROPOSED ${p.invocation.name} ${JSON.stringify(p.invocation.arguments)}\n`));
  else if (event.type === 'approval.requested' && 'approval' in p) write(color.accent(`\nWAITING APPROVAL ${p.approval.id}\nAction: ${p.approval.action}; resources: ${p.approval.resources.join(', ')}\n`));
  else if (event.type === 'tool.completed' && 'result' in p) write(color.muted(`\nCONFIRMED ${p.result.summary}\n`));
  else if (event.type === 'tool.failed' && 'result' in p) write(color.danger(`\nTOOL FAILED ${p.result.summary}\n`));
  else if (event.type === 'checkpoint.created' && 'checkpoint' in p) write(color.muted(`\nCHECKPOINT ${p.checkpoint.sequence} · ${p.nextAction}\n`));
  else if (event.type.startsWith('run.') && event.type !== 'run.resumed') write(`\n${event.type.toUpperCase()}${'reason' in p ? ` · ${String(p.reason)}` : ''}\n`);
}
export async function main(argv = process.argv.slice(2), io: CliIo = { stdout: s => process.stdout.write(s), stderr: s => process.stderr.write(s), stdin: process.stdin, stdoutIsTTY: process.stdout.isTTY }, testDependencies?: CliTestDependencies): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  const command = positionals[0];
  if (values.version) { io.stdout('0.1.0\n'); return 0; }
  if (values.help || !command) { io.stdout(HELP); return values.help || !command ? 0 : 2; }
  const json = values.json;
  const workspace = values.workspace ?? process.cwd();
  const stateDir = values['state-dir'] ?? defaultStateDir();
  const output = (value: unknown): void => io.stdout(JSON.stringify(value, null, json ? undefined : 2) + '\n');
  if (command === 'schema') { output(positionals[1] === 'config' ? jsonSchemaForConfig() : jsonSchemaForTools()); return 0; }
  if (command === 'doctor') {
    const sandbox = new BubblewrapBackend();
    let probe: unknown; let sandboxError: string | null = null;
    try { probe = sandbox.probe(); } catch (error) { sandboxError = safeError(error); }
    let configError: string | null = null; let configured: unknown = null;
    try { const config = loadConfig(workspace, values.config); const profile = resolveProfile(config, values.profile as ProfileName | undefined); configured = { model: profile.model, endpoint: profile.baseUrl, credentialConfigured: Boolean(process.env[profile.apiKeyEnv] ?? (profile.apiKeyEnv === 'CARLS_API_KEY' ? process.env.OPENAI_API_KEY : undefined)), validationConfigured: config.validation !== null }; } catch (error) { configError = safeError(error); }
    const result = { phase: 1, platform: process.platform, arch: process.arch, node: process.version, supportedNode: /^v24\./.test(process.version), sandbox: probe, sandboxError, configured, configError, liveProviderVerified: false, foregroundOnly: true };
    output(result); return sandboxError || !result.supportedNode ? 1 : 0;
  }
  if (['providers', 'models'].includes(command)) {
    const config = loadConfig(workspace, values.config); const profile = resolveProfile(config, values.profile as ProfileName | undefined);
    if (command === 'providers') { output({ configured: { adapter: profile.adapter, endpoint: profile.baseUrl, model: profile.model, credentialEnvironmentVariable: profile.apiKeyEnv, credentialConfigured: Boolean(process.env[profile.apiKeyEnv] ?? process.env.OPENAI_API_KEY), capabilities: profile.capabilities }, liveVerified: false }); return 0; }
    const provider = new OpenAIChatProvider(profile, credentialFor(profile), undefined, config.limits.providerTimeoutMs);
    output({ endpoint: profile.baseUrl, models: await provider.listModels(AbortSignal.timeout(30_000)), capabilities: 'Discovery lists IDs only; tool/vision support is not inferred.' }); return 0;
  }
  if (['status', 'approvals', 'approve', 'deny', 'artifacts', 'artifact', 'pause', 'cancel'].includes(command)) {
    const repository = new Repository(new Database(stateDir));
    try {
      if (command === 'status') { output(positionals[1] ? repository.run(positionals[1]) : repository.runs()); return 0; }
      if (command === 'approvals') { const approvals = repository.approvals().filter(a => values.all || a.state === 'pending'); output(approvals.map(a => ({ ...a, expired: Date.parse(a.expiresAt) <= Date.now() }))); return 0; }
      if (command === 'artifacts') { output(repository.artifactsFor(required(positionals[1], 'run-id'))); return 0; }
      if (command === 'artifact') { const artifact = repository.artifact(required(positionals[1], 'artifact-id')); io.stdout(sanitizeTerminal(repository.artifacts.read(artifact)) + '\n'); return 0; }
      // Control commands never instantiate a model provider or require a key.
      const control = new AgentEngine(repository, {});
      if (command === 'pause' || command === 'cancel') { output(control.requestControl(required(positionals[1], 'run-id'), command, actor())); return 0; }
      const id = required(positionals[1], 'approval-id');
      const scope = values.scope ?? 'once';
      if (!['once', 'run', 'workspace'].includes(scope)) throw new Error('Invalid approval scope');
      const ttl = positive(values['ttl-minutes'], '--ttl-minutes') ?? 15;
      if (ttl > 1440) throw new Error('Approval TTL cannot exceed 1440 minutes');
      output(control.resolveApproval(id, command === 'approve' ? 'allow' : 'deny', scope as 'once' | 'run' | 'workspace', actor(), values.reason ?? null, ttl * 60_000));
      io.stderr('Approval recorded. Resume the same run explicitly; no new run was created.\n'); return 0;
    } finally { repository.close(); }
  }
  if (command === 'events') {
    const repository = new Repository(new Database(stateDir)); const runId = required(positionals[1], 'run-id'); repository.run(runId);
    const controller = new AbortController(); const stop = (): void => controller.abort(); process.once('SIGINT', stop);
    const palette = await loadPalette(); const color = terminalTokens(palette, process.env.CARLS_THEME === 'light' ? 'light' : 'dark', !values['no-color'] && !process.env.NO_COLOR && Boolean(io.stdoutIsTTY));
    const display = new TerminalDisplay(); let cursor = positive(values.after, '--after') ?? 0;
    try {
      if (values.follow) { for await (const event of repository.events.stream(runId, cursor, controller.signal)) { printEvent(event, json, color, display, io.stdout); cursor = event.sequence; } }
      else { for (const event of repository.events.after(runId, cursor, 10_000)) { printEvent(event, json, color, display, io.stdout); cursor = event.sequence; } }
      const tail = display.flush(); if (tail && !json) io.stdout(tail);
      if (!json) io.stdout(`\nCursor: ${cursor}\n`); return 0;
    } finally { process.off('SIGINT', stop); repository.close(); }
  }
  if (command !== 'run' && command !== 'resume') throw new Error(`Unknown or unimplemented command: ${command}. See --help.`);
  if (values.mode && !['ask', 'accept-edits'].includes(values.mode)) throw new Error('Only ASK and ACCEPT_EDITS are implemented');
  const profileName = values.profile as ProfileName | undefined;
  const client = CarlsClient.open({ workspace, stateDir, ...(values.config === undefined ? {} : { configPath: values.config }), ...(profileName === undefined ? {} : { profile: profileName }), ...(testDependencies?.provider ? { provider: testDependencies.provider } : {}) });
  const palette = await loadPalette(); const color = terminalTokens(palette, process.env.CARLS_THEME === 'light' ? 'light' : 'dark', !values['no-color'] && !process.env.NO_COLOR && Boolean(io.stdoutIsTTY));
  const display = new TerminalDisplay();
  let run: Run; let currentRunId: string | null = null;
  let cursor = 0;
  const controller = new AbortController();
  const cancel = (): void => { if (currentRunId) client.engine.requestControl(currentRunId, 'cancel', actor()); controller.abort(); };
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  try {
    if (command === 'run') {
      const budget = { ...(positive(values.budget, '--budget') === undefined ? {} : { maxReportedTokens: positive(values.budget, '--budget')! }), ...(positive(values['max-turns'], '--max-turns') === undefined ? {} : { maxTurns: positive(values['max-turns'], '--max-turns')! }) };
      run = client.start({ workspace: client.workspace, objective: required(positionals[1], 'objective'), mode: (values.mode ?? 'ask') as Mode, ...(profileName === undefined ? {} : { profile: profileName }), budget });
    } else { run = client.repository.run(required(positionals[1], 'run-id')); cursor = client.repository.events.after(run.id, 0, 1_000_000).at(-1)?.sequence ?? 0; }
    currentRunId = run.id;
    if (!json) io.stderr(`Run ${run.id} · ${run.mode.toUpperCase()} · foreground\n`);
    const render = (until: number): void => { while (cursor < until) { const page = client.repository.events.after(run.id, cursor, 1000); if (!page.length) break; for (const event of page) { printEvent(event, json, color, display, io.stdout); cursor = event.sequence; if (cursor >= until) break; } } };
    const execute = async (): Promise<void> => {
      const execution = command === 'run' && cursor === 0 ? client.engine.execute(run.id) : client.resume(run.id);
      const executionState = { active: true };
      const lastSequence = (): number => client.repository.events.after(run.id, 0, 1_000_000).at(-1)?.sequence ?? 0;
      const pump = (async (): Promise<void> => { while (executionState.active) { render(lastSequence()); await new Promise(resolve => setTimeout(resolve, 40)); } })();
      try { run = await execution; }
      finally { executionState.active = false; await pump; render(lastSequence()); }
    };
    await execute();
    const interactive = !values['non-interactive'] && Boolean(io.stdin?.isTTY) && Boolean(io.stdoutIsTTY);
    while (run.state === 'waiting_approval' && interactive) {
      const approval = client.repository.approvals(run.id).find(a => a.state === 'pending');
      if (!approval) break;
      const invocation = client.repository.invocation(approval.invocationId);
      io.stdout(`\nAPPROVAL REQUIRED · ${invocation.name}\n${JSON.stringify(invocation.arguments, null, 2)}\n`);
      if (invocation.effects) io.stdout(sanitizeTerminal(client.repository.artifacts.read(client.repository.artifact(invocation.effects.diffArtifactId))) + '\n');
      const rl = createInterface({ input: io.stdin!, output: process.stdout });
      const answer = await rl.question('Allow [o]nce, [r]un, [w]orkspace (15 min), or [d]eny? '); rl.close();
      if (answer.toLowerCase() === 'd' || !['o','r','w'].includes(answer.toLowerCase())) client.engine.resolveApproval(approval.id, 'deny', 'once', actor(), null);
      else client.engine.resolveApproval(approval.id, 'allow', answer.toLowerCase() === 'w' ? 'workspace' : answer.toLowerCase() === 'r' ? 'run' : 'once', actor(), null);
      await execute();
    }
    const tail = display.flush(); if (tail && !json) io.stdout(tail);
    if (json) output({ result: { runId: run.id, state: run.state, reason: run.blockReason, budget: run.budget, checkpointId: client.repository.latestCheckpoint(run.id)?.checkpoint.id ?? null } });
    else {
      io.stdout(`\n${run.state.toUpperCase()} · ${run.id}\n`);
      if (run.state === 'waiting_approval') io.stdout(`Resolve: carls approvals --state-dir ${stateDir}\nThen: carls approve <approval-id> --scope run --state-dir ${stateDir}\nResume: carls resume ${run.id} --workspace ${workspace} --state-dir ${stateDir}\n`);
      if (run.blockReason) io.stdout(run.blockReason + '\n');
      io.stdout(`Evidence: carls artifacts ${run.id} --state-dir ${stateDir}\nCost: unknown (no price catalog configured).\n`);
    }
    return run.state === 'completed' ? 0 : run.state === 'waiting_approval' ? 2 : run.state === 'paused' ? 3 : 1;
  } finally { currentRunId = null; process.off('SIGINT', cancel); process.off('SIGTERM', cancel); client.close(); }
}
function required(value: string | undefined, name: string): string { if (!value) throw new Error(`Missing ${name}`); return value; }
async function loadPalette() { return parsePalette(JSON.parse(await readFile(fileURLToPath(new URL('../../../palette.json', import.meta.url)), 'utf8'))); }

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (!/^v24\./.test(process.version)) { process.stderr.write('CARLS phase 1 requires verified Node 24 LTS (>=24.22.2).\n'); process.exitCode = 1; }
  else {
    try { process.exitCode = await main(); }
    catch (error) { process.stderr.write(`CARLS error: ${safeError(error)}\n`); process.exitCode = 1; }
  }
}
