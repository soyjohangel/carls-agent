import { randomUUID } from 'node:crypto';
import type { Approval, Artifact, CarlsEvent, Checkpoint, CheckpointManifest, Run, ToolInvocation } from '@carls/contracts';
import type { CreateRunRequest, ChangeModeRequest, ControlRequest, ResolveApprovalRequest } from '@carls/contracts/api';
import type { CarlsClient } from '@carls/sdk';
import { bootId } from '@carls/tools';
import { Scheduler, type Lease } from '@carls/scheduler';
import { BubblewrapBackend } from '@carls/sandbox';
import { CampaignService, type StartCampaignRequest, type CampaignView, type CampaignBudgetChanges } from './campaigns.js';

// The runtime owns the engine and the only SQLite writer. HTTP handlers call
// these methods; they never touch the repository directly.

export interface RuntimeOptions {
  client: CarlsClient;
  stateDir: string;
  startedAt: string;
  /** Injected only by tests; production always uses the configured provider. */
  now?: () => number;
  maxConcurrentWorkers?: number;
}

export interface DaemonHealth {
  status: 'ok'; pid: number; bootId: string | null; startedAt: string; uptimeMs: number;
  workspace: string; stateDir: string; platform: string; node: string; phase: 2;
  acceptingWork: boolean; activeRuns: number; liveProviderVerified: false;
}

interface ActiveExecution { runId: string; promise: Promise<Run>; controller: AbortController; lease: Lease | null }

export class DaemonRuntime {
  readonly client: CarlsClient;
  private readonly startedAtMs: number;
  private readonly executions = new Map<string, ActiveExecution>();
  private readonly streams = new Set<AbortController>();
  readonly scheduler: Scheduler;
  readonly campaigns: CampaignService;
  private readonly workerId = `worker_${randomUUID()}`;
  private readonly queued = new Set<string>();
  private accepting = true;
  private readonly now: () => number;

  constructor(private readonly options: RuntimeOptions) {
    this.client = options.client;
    this.startedAtMs = Date.parse(options.startedAt);
    this.now = options.now ?? (() => Date.now());
    this.scheduler = new Scheduler(this.client.repository.database, { now: this.now, ...(options.maxConcurrentWorkers === undefined ? {} : { maxConcurrentWorkers: options.maxConcurrentWorkers }) });
    this.campaigns = new CampaignService({
      client: this.client, scheduler: this.scheduler, now: this.now,
      enqueue: runId => { this.enqueue(runId); },
      isolation: () => {
        try { const probe = new BubblewrapBackend().probe(); return { available: probe.available, reason: probe.available ? null : 'sandbox probe reports unavailable' }; }
        catch (error) { return { available: false, reason: error instanceof Error ? error.message : String(error) }; }
      }
    });
  }

  // ---- campaigns (HTTP surface delegates here; the service owns the logic) ----
  startCampaign(request: StartCampaignRequest): { campaignId: string; coordinatorRunId: string; state: string } {
    if (!this.accepting) throw new Error('Daemon is shutting down and not accepting new work');
    const started = this.campaigns.start(request);
    return { campaignId: started.campaignId, coordinatorRunId: started.coordinatorRun.id, state: this.campaigns.lifecycle.state(started.campaignId) };
  }
  campaignStatus(campaignId: string): CampaignView { return this.campaigns.status(campaignId); }
  campaignList(): CampaignView[] { return this.campaigns.list(); }
  campaignTasks(campaignId: string) { return this.campaigns.tasks(campaignId); }
  pauseCampaign(campaignId: string, reason: string): CampaignView { return this.campaigns.pause(campaignId, reason); }
  resumeCampaign(campaignId: string): CampaignView {
    if (!this.accepting) throw new Error('Daemon is shutting down and not accepting new work');
    return this.campaigns.resume(campaignId);
  }
  cancelCampaign(campaignId: string, reason: string): CampaignView { return this.campaigns.cancel(campaignId, reason); }
  increaseCampaignBudget(campaignId: string, changes: CampaignBudgetChanges, actorId: string, reason: string): CampaignView {
    return this.campaigns.increaseBudget(campaignId, changes, actorId, reason);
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
  budgetStatus(runId: string): { statuses: { dimension: 'turns' | 'toolCalls' | 'durationMs' | 'reportedTokens' | 'processes' | 'diskBytes'; used: number; limit: number | null; ratio: number | null; state: 'ok' | 'warning' | 'exhausted' | 'unlimited' }[]; costUsd: number | null; costKnown: boolean; costNote: string } {
    this.getRun(runId); // 404 when the run does not exist
    const verdict = this.client.engine.budgetVerdict(runId);
    return { statuses: verdict.statuses, costUsd: verdict.costUsd, costKnown: verdict.costKnown, costNote: verdict.costKnown ? 'Cost computed from recorded prices' : 'Cost UNKNOWN: no price is configured for this model. Unknown is not zero.' };
  }
  increaseBudget(runId: string, request: { maxTurns?: number | undefined; maxToolCalls?: number | undefined; maxDurationMs?: number | undefined; maxReportedTokens?: number | undefined; actorId: string; reason: string }): Run {
    const { actorId, reason, ...changes } = request;
    const updated = this.client.engine.increaseBudget(runId, changes, actorId, reason);
    // A paused run whose only blocker was the budget may now continue.
    if (this.accepting && updated.state === 'paused' && !this.executions.has(runId)) this.enqueue(runId);
    return this.getRun(runId);
  }
  steer(runId: string, instruction: string, actorId: string): Run {
    this.client.engine.steer(runId, instruction, actorId);
    return this.getRun(runId);
  }
  taskQueue(): { tasks: { id: string; runId: string; state: 'pending' | 'running' | 'completed' | 'blocked' | 'failed' | 'cancelled'; priority: number; attempts: number; maxAttempts: number; notBefore: number | null; leaseId: string | null; dependencies: string[] }[]; activeWorkers: number; maxConcurrentWorkers: number } {
    const rows = this.client.repository.database.db.prepare('SELECT id FROM tasks ORDER BY rowid').all() as { id: string }[];
    return {
      tasks: rows.map(row => { const task = this.scheduler.task(row.id); return { ...task, dependencies: this.scheduler.dependencies(task.id) }; }),
      activeWorkers: this.scheduler.activeWorkerCount(),
      maxConcurrentWorkers: this.scheduler.maxConcurrentWorkers
    };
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
    this.client.repository.database.db.prepare("UPDATE tasks SET state='pending', priority=0, updated_at=? WHERE id=?").run(new Date().toISOString(), run.taskId);
    this.enqueue(run.id);
    // Detached by default: the run outlives the requesting client.
    if (!request.detach) await this.executions.get(run.id)?.promise;
    return this.getRun(run.id);
  }

  control(runId: string, request: ControlRequest): Promise<Run> {
    if (request.action === 'resume') {
      if (!this.accepting) throw new Error('Daemon is shutting down and not accepting new work');
      const run = this.getRun(runId);
      if (this.executions.has(runId)) return Promise.resolve(run);
      this.client.repository.database.db.prepare("UPDATE tasks SET state='pending', not_before=NULL, updated_at=? WHERE id=? AND state NOT IN ('completed','cancelled')").run(new Date().toISOString(), run.taskId);
      this.enqueue(runId);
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
    if (this.accepting && request.decision === 'allow' && run.state === 'waiting_approval' && !this.executions.has(run.id)) this.enqueue(run.id);
    return Promise.resolve(approval);
  }

  /** Queue a run and try to admit it under the concurrency limit. */
  private enqueue(runId: string): void {
    this.queued.add(runId);
    this.drainQueue();
  }

  private drainQueue(): void {
    if (!this.accepting) return;
    for (const runId of [...this.queued]) {
      if (this.executions.has(runId)) { this.queued.delete(runId); continue; }
      const run = this.getRun(runId);
      const campaignId = this.campaigns.campaignForTask(run.taskId);
      let claim: { lease: Lease } | null;
      if (campaignId !== null) {
        // Budget is re-checked before every admission, so exhaustion pauses the
        // campaign even if no child happened to settle at the moment it ran out.
        this.campaigns.enforceBudget(campaignId);
        claim = this.campaigns.registry.admit(run.taskId, this.workerId);
      } else {
        claim = this.scheduler.claimTask(run.taskId, this.workerId);
      }
      if (!claim) continue; // concurrency limit, campaign paused, or task not ready
      this.queued.delete(runId);
      this.launch(runId, claim.lease);
    }
  }

  private launch(runId: string, lease: Lease): void {
    if (this.executions.has(runId)) return;
    const controller = new AbortController();
    const heartbeat = setInterval(() => {
      try { this.scheduler.leases.heartbeat(lease); }
      catch { controller.abort(new Error('Task lease lost')); }
    }, 5000);
    heartbeat.unref();
    const promise = this.client.resume(runId)
      .catch((error: unknown) => {
        // Execution errors are already persisted by the engine as blocked/failed.
        // Swallow here so an unhandled rejection cannot kill the daemon.
        process.stderr.write(`[carls] run ${runId} execution error: ${error instanceof Error ? error.message : String(error)}\n`);
        return this.getRun(runId);
      })
      .then(result => {
        clearInterval(heartbeat);
        this.settleTask(lease, result);
        try { this.campaigns.onRunSettled(result); }
        catch (error) { process.stderr.write(`[carls] campaign settlement failed for ${result.id}: ${error instanceof Error ? error.message : String(error)}\n`); }
        this.drainQueue();
        return result;
      })
      .finally(() => {
        this.executions.delete(runId);
        this.repository.database.maybeCheckpoint();
        this.drainQueue();
      });
    this.executions.set(runId, { runId, promise, controller, lease });
  }

  /** Map the durable run state onto the task queue outcome. */
  private settleTask(lease: Lease, run: Run): void {
    try {
      if (run.state === 'completed') {
        // A completed RUN is not a completed TASK for campaign children: the
        // WorkerResult must survive the evidence gate before it is integrated.
        const verdict = this.campaigns.gateChildCompletion(run);
        if (verdict && !verdict.accepted) {
          const detail = verdict.reasons.map(reason => `${reason.code}: ${reason.detail}`).join('; ').slice(0, 800);
          this.scheduler.fail(lease, { effectClass: 'external', message: `WorkerResult rejected; not integrated. ${detail}` });
          return;
        }
        this.scheduler.complete(lease);
        return;
      }
      if (run.state === 'cancelled' || run.state === 'failed') { this.scheduler.fail(lease, { message: run.blockReason ?? 'Run failed', status: 400 }); return; }
      if (run.state === 'blocked') { this.scheduler.fail(lease, { effectClass: 'external', message: run.blockReason ?? 'Blocked for review' }); return; }
      // waiting_approval / paused: release the worker without consuming an attempt outcome.
      this.scheduler.leases.release(lease);
      this.client.repository.database.db.prepare("UPDATE tasks SET state='pending', lease_id=NULL, updated_at=? WHERE id=?").run(new Date().toISOString(), lease.taskId);
    } catch (error) {
      process.stderr.write(`[carls] task settlement failed for ${lease.taskId}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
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

