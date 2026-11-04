#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultStateDir, loadConfig, resolveProfile, OpenAIChatProvider, credentialFor } from '@carls/sdk';
import { BubblewrapBackend } from '@carls/sandbox';
import { parsePalette, terminalTokens } from '@carls/design';
import { jsonSchemaForConfig, jsonSchemaForTools, type CarlsEvent, type Mode, type ProfileName, type Run } from '@carls/contracts';
import { jsonSchemaForApi } from '@carls/contracts/api';
import type { ModelProvider } from '@carls/providers';
import { bootId, sanitizeTerminal, supervisionSupport, TerminalDisplay } from '@carls/tools';
import { DaemonClient } from '@carls/daemon/client';
import { readEndpoint } from '@carls/daemon/endpoint';
import { startDaemon } from '@carls/daemon';

// The CLI is a CLIENT. It never opens SQLite and never evaluates policy.
// Every command is an HTTP request to the daemon that owns the engine.

const HELP = `CARLS Agent · phase 2 · daemon-backed engineering runtime
Usage:
  carls serve [--workspace DIR]         Run the daemon in the foreground
  carls run <objective> [--detach]      Create a run (auto-starts the daemon)
  carls attach <run-id> [--after N]     Stream durable events; detach with Ctrl-C
  carls status [run-id]                 carls events <run-id> [--after N] [--follow]
  carls approvals [--all]               carls approve <approval-id> [--scope once|run|workspace]
  carls deny <approval-id> [--reason text]
  carls pause <run-id>                  carls resume <run-id>        carls cancel <run-id>
  carls mode <run-id> <plan|ask|accept-edits|auto|yolo> --reason TEXT
  carls budget <run-id>                 Show budget usage, cost and limits
  carls budget <run-id> --max-tools N --reason TEXT   Raise a limit and resume
  carls steer <run-id> <instruction>    Add guidance WITHOUT cancelling
  carls campaign start <objective> --mode MODE [--budget N]
                                        Plan and run a campaign (max 3 specialists)
  carls campaign status [id]            carls campaign tasks <id>
  carls campaign pause|resume|cancel <id> --reason TEXT
                                        --budget N on a campaign caps TOOL CALLS
  carls artifacts <run-id>              carls artifact <artifact-id>
  carls providers                       carls models
  carls doctor                          carls schema [config|tools|api]
Options:
  --workspace DIR       Target checkout (default: current directory)
  --state-dir DIR       Daemon-owned SQLite/artifacts (default: XDG state)
  --config FILE         Operator-owned JSON outside target workspace
  --profile NAME        fast | balanced | deep
  --mode MODE           plan | ask (default) | accept-edits | auto | yolo
  --detach              Return the run id immediately; the run keeps running
  --non-interactive     Accepted for compatibility; the CLI never prompts
  --budget N            Maximum reported input+output tokens
  --max-turns N         Maximum model turns
  --scope SCOPE         Approval scope: once (default), run, workspace
  --ttl-minutes N       Approval lifetime, 1–1440 minutes (default 15)
  --json                Stable versioned JSON / NDJSON events
  --no-color            Disable color (NO_COLOR also respected)
  --reason TEXT         Approval explanation or mode-change reason
  --after N             Event sequence cursor
  --follow              Keep reading events until cancelled
  --all                 Include resolved approvals
Detaching or closing this CLI never cancels a run. Use 'carls cancel' to stop one.
Credentials and model come from environment/operator config; see .env.example.
`;

const options = {
  workspace: { type: 'string' as const }, 'state-dir': { type: 'string' as const }, config: { type: 'string' as const },
  profile: { type: 'string' as const }, mode: { type: 'string' as const }, budget: { type: 'string' as const },
  'max-turns': { type: 'string' as const }, 'max-tools': { type: 'string' as const }, 'max-duration-ms': { type: 'string' as const }, 'max-tokens': { type: 'string' as const }, scope: { type: 'string' as const }, 'ttl-minutes': { type: 'string' as const },
  json: { type: 'boolean' as const, default: false }, 'no-color': { type: 'boolean' as const, default: false },
  detach: { type: 'boolean' as const, default: false }, reason: { type: 'string' as const },
  'non-interactive': { type: 'boolean' as const, default: false },
  after: { type: 'string' as const }, follow: { type: 'boolean' as const, default: false }, all: { type: 'boolean' as const, default: false },
  help: { type: 'boolean' as const, default: false }, version: { type: 'boolean' as const, default: false }
};

export interface CliIo { stdout: (text: string) => void; stderr: (text: string) => void; stdin?: NodeJS.ReadStream; stdoutIsTTY?: boolean }
/** TEST ONLY: lets the suite run a real daemon in-process with a scripted provider. */
export interface CliTestDependencies { provider: ModelProvider }

const positive = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
};
// A cursor may legitimately be 0 (start of history).
const cursorValue = (value: string | undefined): number => {
  if (value === undefined) return 0;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error('--after must be a non-negative integer');
  return parsed;
};
const actor = (): string => `local-user:${process.getuid?.() ?? 'unknown'}`;
const required = (value: string | undefined, name: string): string => { if (!value) throw new Error(`Missing ${name}`); return value; };
const safeError = (error: unknown): string => sanitizeTerminal(error instanceof Error ? error.message : String(error)).slice(0, 2000);

async function loadPalette() { return parsePalette(JSON.parse(await readFile(fileURLToPath(new URL('../../../palette.json', import.meta.url)), 'utf8'))); }

function printEvent(event: CarlsEvent, json: boolean, color: ReturnType<typeof terminalTokens>, display: TerminalDisplay, write: (text: string) => void): void {
  if (json) { write(JSON.stringify(event) + '\n'); return; }
  const payload = event.payload;
  if (event.type === 'message.delta' && 'text' in payload) write(display.feed(payload.text));
  else if (event.type === 'run.created') write(color.accent(`CARLS · run ${event.runId}\n`));
  else if (event.type === 'tool.proposed' && 'invocation' in payload) write(color.muted(`\nPROPOSED ${payload.invocation.name} ${JSON.stringify(payload.invocation.arguments)}\n`));
  else if (event.type === 'approval.requested' && 'approval' in payload) write(color.accent(`\nWAITING APPROVAL ${payload.approval.id}\nAction: ${payload.approval.action}; resources: ${payload.approval.resources.join(', ')}\n`));
  else if (event.type === 'tool.completed' && 'result' in payload) write(color.muted(`\nCONFIRMED ${payload.result.summary}\n`));
  else if (event.type === 'tool.failed' && 'result' in payload) write(color.danger(`\nTOOL FAILED ${payload.result.summary}\n`));
  else if (event.type === 'checkpoint.created' && 'checkpoint' in payload) write(color.muted(`\nCHECKPOINT ${payload.checkpoint.sequence} · ${payload.nextAction}\n`));
  else if (event.type === 'mode.changed' && 'to' in payload) write(color.accent(`\nMODE ${payload.from} -> ${payload.to} by ${payload.actorId}\n`));
  else if (event.type.startsWith('run.') && event.type !== 'run.resumed') write(`\n${event.type.toUpperCase()}${'reason' in payload ? ` · ${String(payload.reason)}` : ''}\n`);
}

/** Connect to a running daemon, or start one. Never opens the database here. */
async function connect(params: { workspace: string; stateDir: string; config?: string; io: CliIo; test?: CliTestDependencies }): Promise<{ client: DaemonClient; started: boolean; stop?: () => Promise<void> }> {
  const existing = DaemonClient.discover(params.stateDir);
  if (existing) {
    try {
      const health = await existing.health();
      if (health.workspace !== resolve(params.workspace)) throw new Error(`Daemon at ${params.stateDir} serves ${health.workspace}, not ${params.workspace}. Use a different --state-dir.`);
      return { client: existing, started: false };
    } catch (error) {
      if (error instanceof Error && error.message.includes('serves')) throw error;
      // Endpoint present but unreachable: fall through and start a fresh daemon.
    }
  }
  if (params.test) {
    const handle = await startDaemon({ workspace: params.workspace, stateDir: params.stateDir, provider: params.test.provider, quiet: true, ...(params.config === undefined ? {} : { configPath: params.config }) });
    return { client: new DaemonClient({ endpoint: handle.endpoint }), started: true, stop: handle.close };
  }
  const daemonEntry = fileURLToPath(new URL('../../daemon/dist/main.js', import.meta.url));
  const logPath = join(params.stateDir, 'daemon.log');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(params.stateDir, { recursive: true, mode: 0o700 });
  const fd = openSync(logPath, 'a', 0o600);
  try {
    const child = spawn(process.execPath, [daemonEntry, '--workspace', params.workspace, '--state-dir', params.stateDir, ...(params.config === undefined ? [] : ['--config', params.config])], { detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
  } finally { closeSync(fd); }
  params.io.stderr(`Started a detached CARLS daemon (log: ${logPath}).\n`);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
    const endpoint = readEndpoint(params.stateDir);
    if (endpoint) {
      const client = new DaemonClient({ endpoint });
      try { await client.health(); return { client, started: true }; } catch { /* still starting */ }
    }
  }
  throw new Error(`Daemon did not become ready within 20s. Inspect ${logPath}.`);
}

export async function main(argv = process.argv.slice(2), io: CliIo = { stdout: s => process.stdout.write(s), stderr: s => process.stderr.write(s), stdin: process.stdin, stdoutIsTTY: process.stdout.isTTY }, testDependencies?: CliTestDependencies): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  const command = positionals[0];
  if (values.version) { io.stdout('0.2.0\n'); return 0; }
  if (values.help || !command) { io.stdout(HELP); return 0; }
  const json = values.json;
  const workspace = resolve(values.workspace ?? process.cwd());
  const stateDir = resolve(values['state-dir'] ?? defaultStateDir());
  const output = (value: unknown): void => io.stdout(JSON.stringify({ apiVersion: 1, ok: true, data: value }, null, json ? undefined : 2) + '\n');

  if (command === 'schema') {
    const which = positionals[1];
    io.stdout(JSON.stringify(which === 'config' ? jsonSchemaForConfig() : which === 'api' ? jsonSchemaForApi() : jsonSchemaForTools(), null, 2) + '\n');
    return 0;
  }

  if (command === 'doctor') {
    const sandbox = new BubblewrapBackend();
    let probe: unknown; let sandboxError: string | null = null;
    try { probe = sandbox.probe(); } catch (error) { sandboxError = safeError(error); }
    let configError: string | null = null; let configured: unknown = null;
    try {
      const config = loadConfig(workspace, values.config);
      const profile = resolveProfile(config, values.profile as ProfileName | undefined);
      configured = { model: profile.model, endpoint: profile.baseUrl, credentialConfigured: Boolean(process.env[profile.apiKeyEnv] ?? (profile.apiKeyEnv === 'CARLS_API_KEY' ? process.env.OPENAI_API_KEY : undefined)), validationConfigured: config.validation !== null };
    } catch (error) { configError = safeError(error); }
    const daemon = DaemonClient.discover(stateDir);
    let daemonHealth: unknown = null;
    if (daemon) { try { daemonHealth = await daemon.health(); } catch (error) { daemonHealth = { unreachable: safeError(error) }; } }
    const supportedPlatform = process.platform === 'linux' || process.platform === 'darwin';
    const supervision = supervisionSupport();
    output({
      phase: 2, platform: process.platform, arch: process.arch, node: process.version, bootId: bootId(),
      supportedNode: /^v24\./.test(process.version), supportedPlatform,
      platformNote: supervision.note,
      sandbox: probe, sandboxError, configured, configError, daemon: daemonHealth, liveProviderVerified: false,
      supervision, isolationClaim: sandboxError !== null ? 'none: sandbox unavailable, validation is refused' : 'linux-bubblewrap: namespaces, no network, masked credentials, resource limits'
    });
    return sandboxError !== null || !supportedPlatform ? 1 : 0;
  }

  if (command === 'providers' || command === 'models') {
    const config = loadConfig(workspace, values.config);
    const profile = resolveProfile(config, values.profile as ProfileName | undefined);
    if (command === 'providers') {
      output({ configured: { adapter: profile.adapter, endpoint: profile.baseUrl, model: profile.model, credentialEnvironmentVariable: profile.apiKeyEnv, credentialConfigured: Boolean(process.env[profile.apiKeyEnv] ?? process.env.OPENAI_API_KEY), capabilities: profile.capabilities }, liveVerified: false });
      return 0;
    }
    const provider = new OpenAIChatProvider(profile, credentialFor(profile), undefined, config.limits.providerTimeoutMs);
    output({ endpoint: profile.baseUrl, models: await provider.listModels(AbortSignal.timeout(30_000)), capabilities: 'Discovery lists IDs only; tool/vision support is not inferred.' });
    return 0;
  }

  if (command === 'serve') {
    const handle = await startDaemon({ workspace, stateDir, ...(values.config === undefined ? {} : { configPath: values.config }) });
    io.stderr(`CARLS daemon listening on ${handle.address} (loopback only). Ctrl-C for ordered shutdown.\n`);
    await handle.closed;
    return 0;
  }

  const connection = await connect({ workspace, stateDir, io, ...(values.config === undefined ? {} : { config: values.config }), ...(testDependencies === undefined ? {} : { test: testDependencies }) });
  const client = connection.client;
  try {
    if (command === 'status') { output(positionals[1] ? await client.run(positionals[1]) : await client.listRuns()); return 0; }
    if (command === 'approvals') {
      const approvals = await client.approvals();
      output(values.all ? approvals : approvals.filter(approval => approval.state === 'pending'));
      return 0;
    }
    if (command === 'artifacts') { output(await client.artifacts(required(positionals[1], 'run-id'))); return 0; }
    if (command === 'artifact') {
      const artifactId = required(positionals[1], 'artifact-id');
      const response = await fetch(`${client.endpoint.url}/v1/artifacts/${encodeURIComponent(artifactId)}`, { headers: { Authorization: `Bearer ${client.endpoint.token}` } });
      if (!response.ok) throw new Error(`Artifact request failed (HTTP ${response.status})`);
      io.stdout(sanitizeTerminal(await response.text()) + '\n');
      return 0;
    }
    if (command === 'approve' || command === 'deny') {
      const scope = values.scope ?? 'once';
      if (!['once', 'run', 'workspace'].includes(scope)) throw new Error('Invalid approval scope');
      const ttlMinutes = positive(values['ttl-minutes'], '--ttl-minutes') ?? 15;
      if (ttlMinutes > 1440) throw new Error('Approval TTL cannot exceed 1440 minutes');
      output(await client.resolveApproval(required(positionals[1], 'approval-id'), { decision: command === 'approve' ? 'allow' : 'deny', scope: scope as 'once' | 'run' | 'workspace', actorId: actor(), explanation: values.reason ?? null, ttlMinutes }));
      io.stderr('Approval recorded. An idle waiting run resumes automatically; no new run was created.\n');
      return 0;
    }
    if (command === 'pause' || command === 'cancel' || command === 'resume') {
      output(await client.control(required(positionals[1], 'run-id'), { action: command, actorId: actor() }));
      return 0;
    }
    if (command === 'mode') {
      const mode = positionals[2];
      if (mode !== 'plan' && mode !== 'ask' && mode !== 'accept-edits' && mode !== 'auto' && mode !== 'yolo') throw new Error('Mode must be plan, ask, accept-edits, auto or yolo');
      output(await client.changeMode(required(positionals[1], 'run-id'), { mode, actorId: actor(), reason: required(values.reason, '--reason') }));
      return 0;
    }

    if (command === 'budget') {
      const runId = required(positionals[1], 'run-id');
      const changes: { maxTurns?: number; maxToolCalls?: number; maxDurationMs?: number; maxReportedTokens?: number } = {};
      if (values['max-turns'] !== undefined) changes.maxTurns = Number(values['max-turns']);
      if (values['max-tools'] !== undefined) changes.maxToolCalls = Number(values['max-tools']);
      if (values['max-duration-ms'] !== undefined) changes.maxDurationMs = Number(values['max-duration-ms']);
      if (values['max-tokens'] !== undefined) changes.maxReportedTokens = Number(values['max-tokens']);
      if (Object.keys(changes).length === 0) { output(await client.budget(runId)); return 0; }
      output(await client.increaseBudget(runId, { ...changes, actorId: actor(), reason: required(values.reason, '--reason') }));
      return 0;
    }

    if (command === 'steer') {
      // Steering is NOT cancellation: it adds an operator instruction and leaves
      // the run alive. Cancel remains a separate explicit command.
      output(await client.steer(required(positionals[1], 'run-id'), required(positionals[2], 'instruction'), actor()));
      return 0;
    }


    if (command === 'campaign') {
      const sub = required(positionals[1], 'campaign subcommand (start|status|tasks|pause|resume|cancel)');
      if (sub === 'start') {
        const objective = required(positionals[2], 'objective');
        const mode = (values.mode ?? 'ask') as Mode;
        const budget: { maxToolCalls?: number; maxTokens?: number; maxWallMs?: number } = {};
        // On a campaign, --budget caps aggregate TOOL CALLS (not tokens); tokens
        // and wall time have their own explicit flags to avoid a silent mismatch.
        if (values.budget !== undefined) budget.maxToolCalls = positive(values.budget, '--budget')!;
        if (values['max-tokens'] !== undefined) budget.maxTokens = positive(values['max-tokens'], '--max-tokens')!;
        if (values['max-duration-ms'] !== undefined) budget.maxWallMs = positive(values['max-duration-ms'], '--max-duration-ms')!;
        const started = await client.startCampaign({ objective, mode, ...(Object.keys(budget).length === 0 ? {} : { budget }) });
        const view = await client.campaign(started.campaignId);
        output({ ...started, executionBlocked: view.executionBlocked, executionBlockedReason: view.executionBlockedReason });
        return 0;
      }
      if (sub === 'status') {
        if (positionals[2] === undefined) { output({ campaigns: await client.campaigns() }); return 0; }
        output(await client.campaign(positionals[2]));
        return 0;
      }
      if (sub === 'tasks') { output({ tasks: await client.campaignTasks(required(positionals[2], 'campaign-id')) }); return 0; }
      if (sub === 'pause' || sub === 'resume' || sub === 'cancel') {
        const id = required(positionals[2], 'campaign-id');
        const reason = values.reason ?? (sub === 'resume' ? 'operator resume' : `operator ${sub}`);
        output(await client.campaignControl(id, { action: sub, actorId: actor(), reason }));
        return 0;
      }
      throw new Error(`Unknown campaign subcommand: ${sub}`);
    }

    if (command === 'events' || command === 'attach') {
      const runId = required(positionals[1], 'run-id');
      const palette = await loadPalette();
      const color = terminalTokens(palette, process.env.CARLS_THEME === 'light' ? 'light' : 'dark', !values['no-color'] && !process.env.NO_COLOR && Boolean(io.stdoutIsTTY));
      const display = new TerminalDisplay();
      let cursor = cursorValue(values.after);
      const follow = command === 'attach' || values.follow;
      if (!follow) {
        const page = await client.events(runId, cursor, 10_000);
        for (const event of page.events) { printEvent(event, json, color, display, io.stdout); cursor = event.sequence; }
      } else {
        const controller = new AbortController();
        const stop = (): void => controller.abort();
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
        io.stderr(command === 'attach' ? 'Attached. Ctrl-C detaches; the run keeps running.\n' : 'Following events. Ctrl-C detaches.\n');
        try {
          for await (const event of client.attach(runId, cursor, controller.signal)) { printEvent(event, json, color, display, io.stdout); cursor = event.sequence; }
        } catch (error) { if (!controller.signal.aborted) throw error; }
        finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
      }
      const tail = display.flush(); if (tail && !json) io.stdout(tail);
      if (!json) io.stdout(`\nCursor: ${cursor}\n`);
      return 0;
    }

    if (command === 'run') {
      if (values.mode && !['ask', 'accept-edits'].includes(values.mode)) throw new Error('Only ASK and ACCEPT_EDITS are implemented');
      const budget = {
        ...(positive(values.budget, '--budget') === undefined ? {} : { maxReportedTokens: positive(values.budget, '--budget')! }),
        ...(positive(values['max-turns'], '--max-turns') === undefined ? {} : { maxTurns: positive(values['max-turns'], '--max-turns')! })
      };
      const run = await client.createRun({ objective: required(positionals[1], 'objective'), mode: (values.mode ?? 'ask') as Mode, detach: true, ...(values.profile === undefined ? {} : { profile: values.profile as 'fast' | 'balanced' | 'deep' }), budget });
      if (values.detach) {
        output({ runId: run.id, state: run.state, detached: true });
        io.stderr(`Run ${run.id} started in the daemon. Attach with: carls attach ${run.id}\n`);
        return 0;
      }
      const palette = await loadPalette();
      const color = terminalTokens(palette, process.env.CARLS_THEME === 'light' ? 'light' : 'dark', !values['no-color'] && !process.env.NO_COLOR && Boolean(io.stdoutIsTTY));
      const display = new TerminalDisplay();
      const controller = new AbortController();
      let final: Run = run;
      const stop = (): void => controller.abort();
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      io.stderr(`Run ${run.id} · ${run.mode.toUpperCase()} · daemon-owned (Ctrl-C detaches, does not cancel)\n`);
      try {
        for await (const event of client.attach(run.id, 0, controller.signal)) {
          printEvent(event, json, color, display, io.stdout);
          if (event.type === 'run.waiting_approval' || event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled' || event.type === 'run.blocked' || event.type === 'run.paused') { final = await client.run(run.id); controller.abort(); break; }
        }
      } catch (error) { if (!controller.signal.aborted) throw error; }
      finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
      final = await client.run(run.id);
      const tail = display.flush(); if (tail && !json) io.stdout(tail);
      if (!json) {
        io.stdout(`\n${final.state.toUpperCase()} · ${final.id}\n`);
        if (final.state === 'waiting_approval') io.stdout(`Resolve: carls approvals\nThen: carls approve <approval-id> --scope run\n`);
        if (final.blockReason) io.stdout(final.blockReason + '\n');
        io.stdout(`Evidence: carls artifacts ${final.id}\nCost: unknown (no price catalog configured).\n`);
      } else output({ runId: final.id, state: final.state, reason: final.blockReason, budget: final.budget });
      return final.state === 'completed' ? 0 : final.state === 'waiting_approval' ? 2 : final.state === 'paused' ? 3 : 1;
    }

    throw new Error(`Unknown or unimplemented command: ${command}. See --help.`);
  } finally {
    if (connection.stop) await connection.stop();
  }
}

if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  main().then(code => { process.exitCode = code; }, (error: unknown) => { process.stderr.write(`error: ${safeError(error)}\n`); process.exitCode = 1; });
}
