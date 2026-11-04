#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { CarlsClient, defaultStateDir } from '@carls/sdk';
import { bootId, reconcileProcesses } from '@carls/tools';
import { acquireLock, LockError } from './lock.js';
import { buildServer } from './server.js';
import { DaemonRuntime } from './runtime.js';
import { newToken, removeEndpoint, writeEndpoint, type Endpoint } from './endpoint.js';
import { installShutdown } from './shutdown.js';

// Headless daemon. Owns the agent loop and every SQLite write for one state
// directory. Binds loopback only; there is no remote-bind option in this phase.

export interface DaemonHandle {
  endpoint: Endpoint;
  address: string;
  close: () => Promise<void>;
  /** Resolves once an ordered shutdown has finished. */
  closed: Promise<void>;
  runtime: DaemonRuntime;
}

export interface StartOptions {
  workspace: string;
  stateDir: string;
  configPath?: string;
  port?: number;
  host?: '127.0.0.1';
  drainMs?: number;
  /** TEST ONLY: injected provider. Never reachable from CLI flags. */
  provider?: Parameters<typeof CarlsClient.open>[0]['provider'];
  env?: NodeJS.ProcessEnv;
  quiet?: boolean;
}

export async function startDaemon(options: StartOptions): Promise<DaemonHandle> {
  const workspace = realpathSync(resolve(options.workspace));
  const stateDir = resolve(options.stateDir);
  const lock = acquireLock(stateDir, workspace);
  const log = options.quiet === true ? (): void => {} : (message: string): void => { process.stderr.write(`${message}\n`); };
  let client: CarlsClient | undefined;
  try {
    client = CarlsClient.open({
      workspace, stateDir,
      ...(options.configPath === undefined ? {} : { configPath: options.configPath }),
      ...(options.provider === undefined ? {} : { provider: options.provider }),
      ...(options.env === undefined ? {} : { env: options.env }),
      allowUnconfiguredProvider: true
    });
    // Reconcile processes left active by a previous daemon before accepting work.
    const reconciliation = await reconcileProcesses(client.repository, { policy: 'kill' });
    if (reconciliation.length > 0) log(`[carls] reconciled ${reconciliation.length} process record(s): ${reconciliation.map(item => `${item.action}`).join(', ')}`);
    const startedAt = new Date().toISOString();
    const runtime = new DaemonRuntime({ client, stateDir, startedAt });
    const token = newToken();
    const app = buildServer({ runtime, token });
    // Loopback only. Remote bind is deliberately not configurable in Phase 2.
    await app.listen({ port: options.port ?? 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected a TCP loopback address');
    const endpoint: Endpoint = {
      schemaVersion: 1, apiVersion: 1, pid: process.pid, bootId: bootId(), startedAt,
      workspace, stateDir, transport: 'tcp-loopback',
      url: `http://127.0.0.1:${address.port}`, socketPath: null, token
    };
    writeEndpoint(stateDir, endpoint);
    const cleanup = (): void => { removeEndpoint(stateDir, token); lock.release(); };
    const shutdown = installShutdown({ app, runtime, drainMs: options.drainMs ?? 15_000, cleanup, log });
    log(`[carls] daemon ready pid=${process.pid} url=${endpoint.url} workspace=${workspace}`);
    return {
      endpoint, address: endpoint.url, runtime, closed: shutdown.done,
      close: async () => { await shutdown.trigger('close'); await shutdown.done; }
    };
  } catch (error) {
    client?.close();
    lock.release();
    throw error;
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' }, 'state-dir': { type: 'string' }, config: { type: 'string' },
      port: { type: 'string' }, 'drain-ms': { type: 'string' }, help: { type: 'boolean', short: 'h' }
    },
    allowPositionals: false
  });
  if (values.help === true) {
    process.stdout.write('carls-daemon --workspace <dir> [--state-dir <dir>] [--config <abs file>] [--port <n>] [--drain-ms <n>]\nLoopback only. One daemon per state directory.\n');
    return 0;
  }
  const workspace = values.workspace ?? process.cwd();
  const stateDir = values['state-dir'] ?? defaultStateDir();
  const port = values.port === undefined ? 0 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer in [0, 65535]');
  const drainMs = values['drain-ms'] === undefined ? 15_000 : Number(values['drain-ms']);
  if (!Number.isInteger(drainMs) || drainMs < 1000 || drainMs > 300_000) throw new Error('--drain-ms must be an integer in [1000, 300000]');
  const handle = await startDaemon({ workspace, stateDir, port, drainMs, ...(values.config === undefined ? {} : { configPath: values.config }) });
  // SIGTERM/SIGINT handlers are installed by startDaemon; wait for that ordered
  // shutdown to finish so the lock and endpoint are released before exit.
  await handle.closed;
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === `file://${realpathSync(process.argv[1])}`) {
  main().then(code => { process.exitCode = code; }, (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${error instanceof LockError ? 'lock conflict' : 'daemon error'}: ${message}\n`);
    process.exitCode = error instanceof LockError ? 3 : 1;
  });
}
