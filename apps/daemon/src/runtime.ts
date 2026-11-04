import { randomUUID } from 'node:crypto';
import type { Approval, Artifact, CarlsEvent, Checkpoint, CheckpointManifest, Run, ToolInvocation } from '@carls/contracts';
import type { CreateRunRequest, ChangeModeRequest, ControlRequest, ResolveApprovalRequest } from '@carls/contracts/api';
import type { CarlsClient } from '@carls/sdk';
import { bootId } from '@carls/tools';

// The runtime owns the engine and the only SQLite writer. HTTP handlers call
// these methods; they never touch the repository directly.

export interface RuntimeOptions {
  client: CarlsClient;
  stateDir: string;
  startedAt: string;
  /** Injected only by tests; production always uses the configured provider. */
  now?: () => number;
}

export interface DaemonHealth {
  status: 'ok'; pid: number; bootId: string | null; startedAt: string; uptimeMs: number;
  workspace: string; stateDir: string; platform: string; node: string; phase: 2;
  acceptingWork: boolean; activeRuns: number; liveProviderVerified: false;
}

interface ActiveExecution { runId: string; promise: Promise<Run>; controller: AbortController }

export class DaemonRuntime {
  readonly client: CarlsClient;
  private readonly startedAtMs: number;
  private readonly executions = new Map<string, ActiveExecution>();
  private readonly streams = new Set<AbortController>();
  private accepting = true;
  private readonly now: () => number;

  constructor(private readonly options: RuntimeOptions) {
    this.client = options.client;
    this.startedAtMs = Date.parse(options.startedAt);
    this.now = options.now ?? (() => Date.now());
  }

  get repository() { return this.client.repository; }
  get acceptingWork(): boolean { return this.accepting; }
  stopAccepting(): void { this.accepting = false; }

  health(): DaemonHealth {
    return {
      status: 'ok', pid: process.pid, bootId: bootId(), startedAt: this.options.startedAt,
      uptimeMs: Math.max(0, this.now() - this.startedAtMs), workspace: this.client.workspace,
      stateDir: this.options.stateDir, platform: `${process.platform}-${process.arch}`,
      node: process.version, phase: 2, acceptingWork: this.accepting,
      activeRuns: this.executions.size, liveProviderVerified: false
    };
  }

  activeRunIds(): string[] { return [...this.executions.keys()]; }
  listRuns(): Run[] { return this.client.repository.runs(); }
  getRun(runId: string): Run { return this.client.repository.run(runId); }
  approvals(runId?: string): Approval[] { return this.client.repository.approvals(runId); }
  invocations(runId: string): ToolInvocation[] { this.getRun(runId); return this.client.repository.invocations(runId); }
  artifacts(runId: string): Artifact[] { this.getRun(runId); return this.client.repository.artifactsFor(runId); }
  checkpoint(runId: string): { checkpoint: Checkpoint; manifest: CheckpointManifest } | null { this.getRun(runId); return this.client.repository.latestCheckpoint(runId); }
  readArtifact(artifactId: string): { artifact: Artifact; content: string } {
    const artifact = this.client.repository.artifact(artifactId);
    return { artifact, content: this.client.repository.artifacts.read(artifact) };
  }
  isTerminal(runId: string): boolean {
    const state = this.getRun(runId).state;
    return state === 'completed' || state === 'failed' || state === 'cancelled';
  }
  pendingEventCount(runId: string, after: number): number { return this.client.repository.events.after(runId, after, 1).length; }

  eventPage(runId: string, after: number, limit: number): { events: CarlsEvent[]; cursor: number; hasMore: boolean; snapshot: boolean } {
    this.getRun(runId);
    const events = this.client.repository.events.after(runId, after, limit + 1);
    const hasMore = events.length > limit;
    const page = hasMore ? events.slice(0, limit) : events;
    return { events: page, cursor: page.at(-1)?.sequence ?? after, hasMore, snapshot: false };
  }
  eventStream(runId: string, after: number, signal: AbortSignal): AsyncGenerator<CarlsEvent> {
    return this.client.repository.events.stream(runId, after, signal);
  }
  registerStream(controller: AbortController): void { this.streams.add(controller); }
  unregisterStream(controller: AbortController): void { this.streams.delete(controller); }

  async createRun(request: CreateRunRequest): Promise<Run> {
    if (!this.accepting) throw new Error('Daemon is shutting down and not accepting new work');
    const budget = Object.fromEntries(Object.entries(request.budget ?? {}).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
    const run = this.client.start({
      workspace: this.client.workspace, objective: request.objective, mode: request.mode,
      ...(request.profile === undefined ? {} : { profile: request.profile }),
      budget
    });
    this.launch(run.id, false);
    // Detached by default: the run outlives the requesting client.
    if (!request.detach) await this.executions.get(run.id)?.promise;
    return this.getRun(run.id);
  }

  control(runId: string, request: ControlRequest): Promise<Run> {
    if (request.action === 'resume') {
      if (!this.accepting) throw new Error('Daemon is shutting down and not accepting new work');
      const run = this.getRun(runId);
      if (this.executions.has(runId)) return Promise.resolve(run);
      this.launch(runId, true);
      return Promise.resolve(this.getRun(runId));
    }
    return Promise.resolve(this.client.engine.requestControl(runId, request.action, request.actorId));
  }

  changeMode(runId: string, request: ChangeModeRequest): Run {
    return this.client.engine.changeMode(runId, request.mode, request.actorId, request.reason);
  }

  resolveApproval(approvalId: string, request: ResolveApprovalRequest): Promise<Approval> {
    const approval = this.client.engine.resolveApproval(approvalId, request.decision, request.scope, request.actorId, request.explanation, request.ttlMinutes * 60_000);
    // An approval alone does not resume anything implicitly; the operator (or
    // the CLI acting for them) resumes explicitly. Auto-resume only when the
    // run is idle and waiting, which is the documented headless behaviour.
    const run = this.getRun(approval.runId);
    if (this.accepting && request.decision === 'allow' && run.state === 'waiting_approval' && !this.executions.has(run.id)) this.launch(run.id, true);
    return Promise.resolve(approval);
  }

  private launch(runId: string, resume: boolean): void {
    if (this.executions.has(runId)) return;
    const controller = new AbortController();
    const promise = (resume ? this.client.resume(runId) : this.client.engine.execute(runId))
      .catch((error: unknown) => {
        // Execution errors are already persisted by the engine as blocked/failed.
        // Swallow here so an unhandled rejection cannot kill the daemon.
        process.stderr.write(`[carls] run ${runId} execution error: ${error instanceof Error ? error.message : String(error)}\n`);
        return this.getRun(runId);
      })
      .finally(() => { this.executions.delete(runId); this.repository.database.maybeCheckpoint(); });
    this.executions.set(runId, { runId, promise, controller });
  }

  /** Graceful drain: stop accepting, cancel in-flight tools within a deadline, persist, close. */
  async shutdown(deadlineMs: number): Promise<{ drained: boolean; cancelled: string[] }> {
    this.stopAccepting();
    for (const stream of this.streams) stream.abort();
    const cancelled: string[] = [];
    const active = [...this.executions.values()];
    if (active.length > 0) {
      const drained = await Promise.race([
        Promise.all(active.map(execution => execution.promise)).then(() => true),
        new Promise<false>(resolve => { const timer = setTimeout(() => resolve(false), deadlineMs); timer.unref(); })
      ]);
      if (!drained) {
        for (const execution of active) {
          try { this.client.engine.requestControl(execution.runId, 'cancel', 'daemon-shutdown'); cancelled.push(execution.runId); } catch { /* already terminal */ }
        }
        await Promise.race([
          Promise.all(active.map(execution => execution.promise)),
          new Promise<void>(resolve => { const timer = setTimeout(resolve, Math.max(1000, Math.floor(deadlineMs / 2))); timer.unref(); })
        ]);
      }
    }
    this.repository.database.checkpointWal('TRUNCATE');
    return { drained: this.executions.size === 0, cancelled };
  }

  close(): void { this.client.close(); }
}

export function newWorkerId(): string { return `worker_${randomUUID()}`; }
