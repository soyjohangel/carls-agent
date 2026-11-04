import { randomUUID } from 'node:crypto';
import { array } from 'zod';
import { approvalSchema, artifactSchema, agentInstanceSchema, checkpointManifestSchema, checkpointSchema, messageSchema, policyRevisionSchema, runSchema, taskSchema, toolInvocationSchema, type Approval, type Artifact, type Checkpoint, type CheckpointManifest, type Message, type Run, type RunState, type ToolInvocation, type PolicyRevision, type Task, type AgentInstance, assertTransition } from '@carls/contracts';
import type { Database } from './database.js';
import { ArtifactStore } from './artifact-store.js';
import { EventStore } from './event-store.js';
export interface RunClaim { token: string; expiresAt: number }
export class Repository {
  readonly artifacts: ArtifactStore;
  readonly events: EventStore;
  constructor(readonly database: Database) { this.artifacts = new ArtifactStore(database.directory); this.events = new EventStore(database); }
  private one<T>(table: string, id: string, schema: { parse: (value: unknown) => T }, column = 'id'): T {
    if (!/^[a-z_]+$/.test(table) || !/^[a-z_]+$/.test(column)) throw new Error('Invalid storage identifier');
    const row = this.database.db.prepare(`SELECT data FROM ${table} WHERE ${column}=?`).get(id) as { data: string } | undefined;
    if (!row) throw new Error(`${table} record not found: ${id}`);
    return schema.parse(JSON.parse(row.data));
  }
  private rows<T>(table: string, runId: string, schema: { parse: (value: unknown) => T }, order = 'rowid'): T[] {
    if (!/^[a-z_]+$/.test(table) || !/^[a-z_]+$/.test(order)) throw new Error('Invalid storage identifier');
    return (this.database.db.prepare(`SELECT data FROM ${table} WHERE run_id=? ORDER BY ${order}`).all(runId) as { data: string }[]).map(row => schema.parse(JSON.parse(row.data)));
  }
  createRun(run: Run, workspaceRoot: string, task: Task, agent: AgentInstance, policy: PolicyRevision, objective: string): void {
    runSchema.parse(run); taskSchema.parse(task); agentInstanceSchema.parse(agent); policyRevisionSchema.parse(policy);
    this.database.transaction(() => {
      const now = run.createdAt;
      this.database.db.prepare('INSERT INTO workspaces(id,root,created_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET root=excluded.root').run(run.workspaceId, workspaceRoot, now);
      this.database.db.prepare('INSERT INTO sessions(id,workspace_id,created_at) VALUES (?,?,?)').run(run.sessionId, run.workspaceId, now);
      this.database.db.prepare('INSERT INTO runs(id,workspace_id,session_id,data,state,updated_at) VALUES (?,?,?,?,?,?)').run(run.id, run.workspaceId, run.sessionId, JSON.stringify(run), run.state, now);
      this.database.db.prepare('INSERT INTO tasks(id,run_id,data) VALUES (?,?,?)').run(task.id, run.id, JSON.stringify(task));
      this.database.db.prepare('INSERT INTO agents(id,run_id,data) VALUES (?,?,?)').run(agent.id, run.id, JSON.stringify(agent));
      this.database.db.prepare('INSERT INTO policy_revisions(id,run_id,data) VALUES (?,?,?) ON CONFLICT DO NOTHING').run(policy.id, run.id, JSON.stringify(policy));
      this.events.append(run.id, { type: 'run.created', payload: { objective, mode: run.mode, workspaceId: run.workspaceId } });
      this.events.append(run.id, { type: 'policy.changed', payload: { policy, actorId: 'operator-config' } });
      this.events.append(run.id, { type: 'task.started', payload: { taskId: task.id } });
      this.events.append(run.id, { type: 'agent.spawned', payload: { agentId: agent.id, role: 'engineer' } });
      this.messagesReplace(run.id, [{ role: 'user', content: objective }]);
    });
  }
  run(id: string): Run { return this.one('runs', id, runSchema); }
  runs(): Run[] { return (this.database.db.prepare('SELECT data FROM runs ORDER BY updated_at DESC').all() as { data: string }[]).map(r => runSchema.parse(JSON.parse(r.data))); }
  workspaceRoot(id: string): string { return (this.database.db.prepare('SELECT root FROM workspaces WHERE id=?').get(id) as { root: string }).root; }
  policy(id: string): PolicyRevision { return this.one('policy_revisions', id, policyRevisionSchema); }
  savePolicy(runId: string, policy: PolicyRevision): void {
    policyRevisionSchema.parse(policy);
    this.database.db.prepare('INSERT INTO policy_revisions(id,run_id,data) VALUES (?,?,?) ON CONFLICT DO NOTHING').run(policy.id, runId, JSON.stringify(policy));
  }
  policies(runId: string): PolicyRevision[] { return this.rows('policy_revisions', runId, policyRevisionSchema); }
  task(runId: string): Task { return this.one('tasks', runId, taskSchema, 'run_id'); }
  saveRun(run: Run): void {
    runSchema.parse(run);
    this.database.transaction(() => {
      const previous = this.run(run.id);
      if (previous.state !== run.state) assertTransition(previous.state, run.state);
      this.database.db.prepare('UPDATE runs SET data=?,state=?,updated_at=? WHERE id=?').run(JSON.stringify(run), run.state, new Date().toISOString(), run.id);
      const task = this.task(run.id);
      const state = run.state === 'waiting_approval' || run.state === 'paused' || run.state === 'blocked' ? 'blocked' : run.state === 'running' || run.state === 'planning' ? 'running' : run.state === 'queued' ? 'pending' : run.state;
      this.database.db.prepare('UPDATE tasks SET data=? WHERE id=?').run(JSON.stringify({ ...task, state }), task.id);
      const agent = this.one('agents', run.id, agentInstanceSchema, 'run_id');
      const agentState = run.state === 'completed' ? 'finished' : run.state === 'failed' ? 'failed' : run.state === 'cancelled' ? 'cancelled' : 'active';
      this.database.db.prepare('UPDATE agents SET data=? WHERE id=?').run(JSON.stringify({ ...agent, state: agentState }), agent.id);
    });
  }
  messages(runId: string): Message[] { return (this.database.db.prepare('SELECT data FROM messages WHERE run_id=? ORDER BY ordinal').all(runId) as { data: string }[]).map(r => messageSchema.parse(JSON.parse(r.data))); }
  messagesReplace(runId: string, messages: Message[]): void {
    array(messageSchema).parse(messages);
    this.database.transaction(() => {
      this.database.db.prepare('DELETE FROM messages WHERE run_id=?').run(runId);
      const stmt = this.database.db.prepare('INSERT INTO messages(run_id,ordinal,data) VALUES (?,?,?)');
      messages.forEach((message, index) => stmt.run(runId, index, JSON.stringify(message)));
    });
  }
  appendMessage(runId: string, message: Message): void { this.messagesReplace(runId, [...this.messages(runId), message]); }
  invocation(id: string): ToolInvocation { return this.one('invocations', id, toolInvocationSchema); }
  invocations(runId: string): ToolInvocation[] { return this.rows('invocations', runId, toolInvocationSchema); }
  saveInvocation(invocation: ToolInvocation): void {
    toolInvocationSchema.parse(invocation);
    this.database.db.prepare('INSERT INTO invocations(id,run_id,call_id,data) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(invocation.id, invocation.runId, invocation.callId, JSON.stringify(invocation));
  }
  approval(id: string): Approval { return this.one('approvals', id, approvalSchema); }
  approvals(runId?: string): Approval[] {
    const rows = runId ? this.database.db.prepare('SELECT data FROM approvals WHERE run_id=? ORDER BY rowid').all(runId) : this.database.db.prepare('SELECT data FROM approvals ORDER BY rowid').all();
    return (rows as { data: string }[]).map(r => approvalSchema.parse(JSON.parse(r.data)));
  }
  saveApproval(approval: Approval): void {
    approvalSchema.parse(approval);
    this.database.db.prepare('INSERT INTO approvals(id,run_id,workspace_id,data) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(approval.id, approval.runId, approval.workspaceId, JSON.stringify(approval));
  }
  artifact(id: string): Artifact { return this.one('artifacts', id, artifactSchema); }
  artifactsFor(runId: string): Artifact[] { return this.rows('artifacts', runId, artifactSchema); }
  saveArtifact(artifact: Artifact): void {
    artifactSchema.parse(artifact);
    this.database.transaction(() => {
      this.database.db.prepare('INSERT INTO artifacts(id,run_id,data) VALUES (?,?,?)').run(artifact.id, artifact.runId, JSON.stringify(artifact));
      this.events.append(artifact.runId, { type: 'artifact.created', payload: { artifact } });
    });
  }
  checkpoint(manifest: CheckpointManifest): Checkpoint {
    checkpointManifestSchema.parse(manifest);
    const written = this.artifacts.write(manifest.runId, 'checkpoint', JSON.stringify(manifest, null, 2));
    return this.database.transaction(() => {
      this.saveArtifact(written.artifact);
      const row = this.database.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS seq FROM checkpoints WHERE run_id=?').get(manifest.runId) as { seq: number };
      const checkpoint = checkpointSchema.parse({ id: manifest.checkpointId, runId: manifest.runId, sequence: row.seq, artifactId: written.artifact.id, createdAt: manifest.createdAt, manifestHash: written.artifact.sha256 });
      this.database.db.prepare('INSERT INTO checkpoints(id,run_id,sequence,artifact_id,manifest_hash,created_at) VALUES (?,?,?,?,?,?)').run(checkpoint.id, checkpoint.runId, checkpoint.sequence, checkpoint.artifactId, checkpoint.manifestHash, checkpoint.createdAt);
      this.events.append(manifest.runId, { type: 'checkpoint.created', payload: { checkpoint, nextAction: manifest.nextAction } }, 'engine');
      return checkpoint;
    });
  }
  latestCheckpoint(runId: string): { checkpoint: Checkpoint; manifest: CheckpointManifest } | null {
    const row = this.database.db.prepare('SELECT id FROM checkpoints WHERE run_id=? ORDER BY sequence DESC LIMIT 1').get(runId) as { id: string } | undefined;
    if (!row) return null;
    const raw = this.database.db.prepare('SELECT id,run_id,sequence,artifact_id,manifest_hash,created_at FROM checkpoints WHERE id=?').get(row.id) as { id: string; run_id: string; sequence: number; artifact_id: string; manifest_hash: string; created_at: string };
    const checkpoint = checkpointSchema.parse({ id: raw.id, runId: raw.run_id, sequence: raw.sequence, artifactId: raw.artifact_id, manifestHash: raw.manifest_hash, createdAt: raw.created_at });
    const manifest = checkpointManifestSchema.parse(JSON.parse(this.artifacts.read(this.artifact(checkpoint.artifactId))));
    if (manifest.checkpointId !== checkpoint.id || manifest.runId !== runId) throw new Error('Checkpoint identity mismatch');
    return { checkpoint, manifest };
  }
  claim(runId: string, leaseMs: number): RunClaim {
    return this.database.transaction(() => {
      const now = Date.now();
      const current = this.database.db.prepare('SELECT expires_at FROM run_claims WHERE run_id=?').get(runId) as { expires_at: number } | undefined;
      if (current && current.expires_at > now) throw new Error(`Run is owned by another engine; retry after ${new Date(current.expires_at).toISOString()}`);
      const claim = { token: randomUUID(), expiresAt: now + leaseMs };
      this.database.db.prepare('INSERT INTO run_claims(run_id,token,pid,expires_at) VALUES (?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET token=excluded.token,pid=excluded.pid,expires_at=excluded.expires_at').run(runId, claim.token, process.pid, claim.expiresAt);
      return claim;
    });
  }
  hasActiveClaim(runId: string): boolean { return this.database.db.prepare('SELECT 1 FROM run_claims WHERE run_id=? AND expires_at>?').get(runId, Date.now()) !== undefined; }
  renew(runId: string, claim: RunClaim, leaseMs: number): void {
    const result = this.database.db.prepare('UPDATE run_claims SET expires_at=? WHERE run_id=? AND token=? AND expires_at>?').run(Date.now() + leaseMs, runId, claim.token, Date.now());
    if (result.changes !== 1) throw new Error('Engine claim lost; stopping without further effects');
    claim.expiresAt = Date.now() + leaseMs;
  }
  assertClaim(runId: string, claim: RunClaim): void {
    const row = this.database.db.prepare('SELECT token FROM run_claims WHERE run_id=? AND expires_at>?').get(runId, Date.now()) as { token: string } | undefined;
    if (row?.token !== claim.token) throw new Error('Engine claim lost');
  }
  release(runId: string, claim: RunClaim): void { this.database.db.prepare('DELETE FROM run_claims WHERE run_id=? AND token=?').run(runId, claim.token); }
  close(): void { this.database.close(); }
}
export type { Checkpoint, CheckpointManifest, RunState };
