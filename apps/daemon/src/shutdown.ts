import type { FastifyInstance } from 'fastify';
import type { DaemonRuntime } from './runtime.js';

// Ordered shutdown: stop accepting, drain or cancel in-flight work within a
// deadline, persist, close the server, then release the lock and endpoint.
// SIGKILL cannot be handled; recovery on the next start covers that case.

export interface ShutdownOptions {
  app: FastifyInstance;
  runtime: DaemonRuntime;
  drainMs: number;
  cleanup: () => void;
  log?: (message: string) => void;
}

export function installShutdown(options: ShutdownOptions): { trigger: (signal: string) => Promise<void>; done: Promise<void> } {
  const log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`));
  let started = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>(resolve => { resolveDone = resolve; });

  const trigger = async (signal: string): Promise<void> => {
    if (started) return;
    started = true;
    log(`[carls] ${signal}: stopping acceptance and draining`);
    options.runtime.stopAccepting();
    try {
      const result = await options.runtime.shutdown(options.drainMs);
      log(`[carls] drain complete: drained=${String(result.drained)} cancelled=${result.cancelled.length}`);
    } catch (error) {
      log(`[carls] drain error: ${error instanceof Error ? error.message : String(error)}`);
    }
    try { await options.app.close(); } catch { /* already closing */ }
    try { options.runtime.close(); } catch { /* already closed */ }
    try { options.cleanup(); } catch { /* best effort */ }
    resolveDone();
  };

  const onSignal = (signal: NodeJS.Signals): void => { void trigger(signal); };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  return { trigger, done };
}
