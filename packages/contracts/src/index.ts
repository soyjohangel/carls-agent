import { z } from 'zod';
import { validationConfigSchema } from './config.js';

export const idSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
export const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const timestampSchema = z.iso.datetime();
export const relativePathSchema = z.string().min(1).max(4096).refine(p => !p.startsWith('/') && !p.includes('\\') && !p.includes('\0') && p.split('/').every(s => s !== '..' && s !== ''), 'workspace-relative path required');
export const modeSchema = z.enum(['plan', 'ask', 'accept-edits', 'auto', 'yolo']);
export type Mode = z.infer<typeof modeSchema>;
export const runStateSchema = z.enum(['queued', 'planning', 'running', 'waiting_approval', 'blocked', 'paused', 'completed', 'failed', 'cancelled']);
export type RunState = z.infer<typeof runStateSchema>;
const transitions: Record<RunState, readonly RunState[]> = {
  queued: ['planning', 'failed', 'cancelled'],
  planning: ['running', 'failed', 'cancelled', 'blocked'],
  running: ['waiting_approval', 'blocked', 'paused', 'completed', 'failed', 'cancelled'],
  waiting_approval: ['running', 'paused', 'blocked', 'failed', 'cancelled'],
  paused: ['running', 'blocked', 'failed', 'cancelled'],
  blocked: ['running', 'failed', 'cancelled'],
  completed: [], failed: [], cancelled: []
};
export const terminalState = (state: RunState): boolean => transitions[state].length === 0;
export function assertTransition(from: RunState, to: RunState): void {
  if (!transitions[from].includes(to)) throw new Error(`Invalid run transition: ${from} -> ${to}`);
}
export type Task = z.infer<typeof taskSchema>;
export type AgentInstance = z.infer<typeof agentInstanceSchema>;
export const workspaceSchema = z.object({ id: idSchema, root: z.string().min(1), createdAt: timestampSchema }).strict();
export const sessionSchema = z.object({ id: idSchema, workspaceId: idSchema, createdAt: timestampSchema }).strict();
export const taskSchema = z.object({ id: idSchema, runId: idSchema, objective: z.string().min(1).max(20_000), state: z.enum(['pending', 'running', 'completed', 'blocked', 'failed', 'cancelled']), ownerAgentId: idSchema }).strict();
export const agentInstanceSchema = z.object({ id: idSchema, runId: idSchema, taskId: idSchema, role: z.literal('engineer'), parentAgentId: idSchema.nullable(), state: z.enum(['active', 'finished', 'failed', 'cancelled']) }).strict();
export const budgetSchema = z.object({ maxTurns: z.number().int().min(1).max(40), maxToolCalls: z.number().int().min(1).max(100), maxDurationMs: z.number().int().min(1000).max(3_600_000), maxReportedTokens: z.number().int().min(1).max(2_000_000), usedTurns: z.number().int().nonnegative(), usedToolCalls: z.number().int().nonnegative(), reportedInputTokens: z.number().int().nonnegative().nullable(), reportedOutputTokens: z.number().int().nonnegative().nullable(), estimatedCostUsd: z.null() });
export type Budget = z.infer<typeof budgetSchema>;
export const providerProfileSchema = z.object({ id: idSchema, adapter: z.literal('openai-chat-completions'), baseUrl: z.url(), model: z.string().min(1).max(200), apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/), capabilities: z.object({ text: z.literal(true), toolCalling: z.literal(true), streaming: z.literal(true), vision: z.literal(false), structuredOutput: z.literal(false), toolStreaming: z.literal(true), nativeTools: z.literal(false), computerUse: z.literal(false) }).strict(), contextWindow: z.number().int().positive().nullable(), maxOutputTokens: z.number().int().positive().max(32_768), privacy: z.enum(['operator-configured-remote']) }).strict();
export type ProviderProfile = z.infer<typeof providerProfileSchema>;
export const policyRevisionSchema = z.object({ id: idSchema, revision: z.number().int().positive(), presetVersion: z.union([z.literal(1), z.literal(2)]), mode: modeSchema, workspaceId: idSchema, digest: hashSchema, denyPaths: z.array(relativePathSchema), askPaths: z.array(relativePathSchema) }).strict();
export type PolicyRevision = z.infer<typeof policyRevisionSchema>;
export const runSchema = z.object({ id: idSchema, workspaceId: idSchema, sessionId: idSchema, taskId: idSchema, agentId: idSchema, objective: z.string().min(1).max(20_000), state: runStateSchema, mode: modeSchema, profile: providerProfileSchema, policyRevisionId: idSchema, validation: validationConfigSchema.nullable(), budget: budgetSchema, createdAt: timestampSchema, updatedAt: timestampSchema, startedAt: timestampSchema.nullable(), finishedAt: timestampSchema.nullable(), blockReason: z.string().max(4000).nullable(), controlRequest: z.enum(['pause', 'cancel']).nullable() }).strict();
export type Run = z.infer<typeof runSchema>;
export const toolNameSchema = z.enum(['fs.list', 'fs.read', 'fs.search', 'fs.patch', 'validation.run']);
export type ToolName = z.infer<typeof toolNameSchema>;
export const toolArgumentsSchema = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('fs.list'), path: relativePathSchema.default('.'), limit: z.number().int().min(1).max(500).default(200) }).strict(),
  z.object({ tool: z.literal('fs.read'), path: relativePathSchema, offset: z.number().int().min(1).max(1_000_000).default(1), lines: z.number().int().min(1).max(400).default(200) }).strict(),
  z.object({ tool: z.literal('fs.search'), query: z.string().min(1).max(500), path: relativePathSchema.default('.'), limit: z.number().int().min(1).max(100).default(50) }).strict(),
  z.object({ tool: z.literal('fs.patch'), path: relativePathSchema, expectedHash: hashSchema, oldText: z.string().min(1).max(65_536), newText: z.string().max(65_536) }).strict(),
  z.object({ tool: z.literal('validation.run') }).strict()
]);
export type ToolArguments = z.infer<typeof toolArgumentsSchema>;
export const toolCallSchema = z.object({ callId: z.string().min(1).max(200), name: z.string().min(1).max(100), arguments: z.record(z.string(), z.unknown()) }).strict();
export type ToolCall = z.infer<typeof toolCallSchema>;
export const toolResultSchema = z.object({ ok: z.boolean(), summary: z.string().max(2000), data: z.record(z.string(), z.unknown()), artifactIds: z.array(idSchema), truncated: z.boolean(), durationMs: z.number().nonnegative() }).strict();
export type ToolResult = z.infer<typeof toolResultSchema>;
export const invocationStateSchema = z.enum(['proposed', 'started', 'completed', 'failed', 'denied', 'unknown']);
export const toolInvocationSchema = z.object({ id: idSchema, runId: idSchema, callId: z.string(), name: toolNameSchema, arguments: toolArgumentsSchema, argumentDigest: hashSchema, resources: z.array(z.string()), state: invocationStateSchema, policyRevisionId: idSchema, result: toolResultSchema.nullable(), pid: z.number().int().positive().nullable(), effects: z.object({ path: relativePathSchema, beforeHash: hashSchema, afterHash: hashSchema, diffArtifactId: idSchema }).strict().nullable(), createdAt: timestampSchema, finishedAt: timestampSchema.nullable() }).strict();
export type ToolInvocation = z.infer<typeof toolInvocationSchema>;
export const approvalSchema = z.object({ id: idSchema, runId: idSchema, invocationId: idSchema, workspaceId: idSchema, action: toolNameSchema, argumentDigest: hashSchema, resources: z.array(z.string()), policyRevisionId: idSchema, state: z.enum(['pending', 'allowed', 'denied', 'expired', 'superseded']), scope: z.enum(['once', 'run', 'workspace']).nullable(), createdAt: timestampSchema, expiresAt: timestampSchema, resolvedAt: timestampSchema.nullable(), actorId: z.string().max(128).nullable(), explanation: z.string().max(2000).nullable() }).strict();
export type Approval = z.infer<typeof approvalSchema>;
export const artifactSchema = z.object({ id: idSchema, runId: idSchema, kind: z.enum(['inventory', 'diff', 'tool-output', 'checkpoint', 'git-status', 'report']), mediaType: z.string(), sha256: hashSchema, bytes: z.number().int().nonnegative(), relativePath: z.string(), createdAt: timestampSchema }).strict();
export type Artifact = z.infer<typeof artifactSchema>;
export const messageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('user'), content: z.string().max(200_000) }).strict(),
  z.object({ role: z.literal('assistant'), content: z.string().max(200_000), toolCalls: z.array(toolCallSchema).max(8) }).strict(),
  z.object({ role: z.literal('tool'), callId: z.string(), content: z.string().max(30_000) }).strict()
]);
export type Message = z.infer<typeof messageSchema>;
export const usageSchema = z.object({ inputTokens: z.number().int().nonnegative().nullable(), outputTokens: z.number().int().nonnegative().nullable(), cachedTokens: z.number().int().nonnegative().nullable() }).strict();
export type Usage = z.infer<typeof usageSchema>;
export const checkpointManifestSchema = z.object({ schemaVersion: z.literal(1), checkpointId: idSchema, runId: idSchema, sequence: z.number().int().nonnegative(), createdAt: timestampSchema, runState: runStateSchema, nextAction: z.enum(['model', 'tool', 'approval', 'review', 'done']), messages: z.array(messageSchema), invocationIds: z.array(idSchema), pendingApprovalIds: z.array(idSchema), artifactIds: z.array(idSchema), policyRevisionId: idSchema, profileId: idSchema, model: z.string(), git: z.object({ root: z.string().nullable(), head: z.string().nullable(), statusHash: hashSchema }).strict(), fileFingerprints: z.record(z.string(), hashSchema.nullable()), validation: validationConfigSchema.nullable(), policyDigest: hashSchema, workspaceRoot: z.string(), reason: z.string().max(4000) }).strict();
export type CheckpointManifest = z.infer<typeof checkpointManifestSchema>;
export const checkpointSchema = z.object({ id: idSchema, runId: idSchema, sequence: z.number().int().nonnegative(), artifactId: idSchema, createdAt: timestampSchema, manifestHash: hashSchema }).strict();
export type Checkpoint = z.infer<typeof checkpointSchema>;

const envelope = { schemaVersion: z.literal(1), eventId: idSchema, runId: idSchema, sequence: z.number().int().positive(), timestamp: timestampSchema, actorId: z.string().min(1).max(128), correlationId: idSchema.nullable() };
const empty = z.object({}).strict();
const reason = z.object({ reason: z.string().max(4000) }).strict();
export const eventSchema = z.discriminatedUnion('type', [
  z.object({ ...envelope, type: z.literal('run.created'), payload: z.object({ objective: z.string(), mode: modeSchema, workspaceId: idSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('run.started'), payload: z.object({ resumed: z.boolean(), checkpointId: idSchema.nullable() }).strict() }).strict(),
  ...(['run.paused', 'run.waiting_approval', 'run.blocked', 'run.failed', 'run.cancelled'] as const).map(type => z.object({ ...envelope, type: z.literal(type), payload: reason }).strict()),
  z.object({ ...envelope, type: z.literal('run.completed'), payload: z.object({ summary: z.string().max(20_000), artifactIds: z.array(idSchema) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('task.started'), payload: z.object({ taskId: idSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('task.completed'), payload: z.object({ taskId: idSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('agent.spawned'), payload: z.object({ agentId: idSchema, role: z.literal('engineer') }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('agent.finished'), payload: z.object({ agentId: idSchema, state: z.enum(['finished', 'failed', 'cancelled']) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('message.delta'), payload: z.object({ messageId: idSchema, text: z.string().max(8192) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('tool.proposed'), payload: z.object({ invocation: toolInvocationSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('tool.started'), payload: z.object({ invocationId: idSchema, name: toolNameSchema, pid: z.number().int().positive().nullable() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('tool.output'), payload: z.object({ invocationId: idSchema, stream: z.enum(['stdout', 'stderr']), text: z.string().max(8192), truncated: z.boolean() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('tool.completed'), payload: z.object({ invocationId: idSchema, result: toolResultSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('tool.rejected'), payload: z.object({ callId: z.string(), name: z.string(), reason: z.string().max(4000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('tool.failed'), payload: z.object({ invocationId: idSchema, result: toolResultSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('approval.requested'), payload: z.object({ approval: approvalSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('approval.resolved'), payload: z.object({ approval: approvalSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('checkpoint.created'), payload: z.object({ checkpoint: checkpointSchema, nextAction: checkpointManifestSchema.shape.nextAction }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('artifact.created'), payload: z.object({ artifact: artifactSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('budget.warning'), payload: z.object({ dimension: z.string(), used: z.number().nonnegative(), limit: z.number().nullable(), ratio: z.number().nullable() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('budget.exhausted'), payload: z.object({ dimension: z.string(), used: z.number().nonnegative(), limit: z.number().nullable(), reason: z.string().max(2000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('budget.increased'), payload: z.object({ actorId: z.string().max(128), reason: z.string().max(2000), budget: budgetSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('run.steered'), payload: z.object({ actorId: z.string().max(128), instruction: z.string().max(20_000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('budget.updated'), payload: z.object({ budget: budgetSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('policy.changed'), payload: z.object({ policy: policyRevisionSchema, actorId: z.string() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('mode.changed'), payload: z.object({ from: modeSchema, to: modeSchema, actorId: z.string(), reason: z.string().max(2000), policyRevisionId: idSchema, reevaluatedApprovals: z.number().int().nonnegative() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('control.requested'), payload: z.object({ action: z.enum(['pause', 'cancel']), actorId: z.string() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('provider.failed'), payload: reason }).strict(),
  z.object({ ...envelope, type: z.literal('provider.completed'), payload: z.object({ model: z.string().min(1).max(200), finishReason: z.string().min(1).max(100), usage: usageSchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('provider.retrying'), payload: z.object({ attempt: z.number().int().positive(), delayMs: z.number().nonnegative(), reason: z.string().max(2000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('approval.superseded'), payload: z.object({ approvalId: idSchema, reason: z.string().max(2000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('effect.skipped'), payload: z.object({ invocationId: idSchema, reason: z.string().max(2000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('effect.ambiguous'), payload: z.object({ invocationId: idSchema, effectClass: z.enum(['read', 'workspace-write', 'process', 'external']), reason: z.string().max(2000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('process.started'), payload: z.object({ processId: idSchema, invocationId: idSchema, pid: z.number().int().positive(), pgid: z.number().int().nullable(), command: z.string().max(4000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('process.exited'), payload: z.object({ processId: idSchema, pid: z.number().int().positive(), exitCode: z.number().int().nullable(), signal: z.string().nullable(), streamsClosed: z.boolean() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('process.lost'), payload: z.object({ processId: idSchema, pid: z.number().int().positive(), reason: z.string().max(2000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('process.reaped'), payload: z.object({ processId: idSchema, pid: z.number().int().positive(), reason: z.string().max(2000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('process.orphaned'), payload: z.object({ processId: idSchema, pid: z.number().int().positive(), reason: z.string().max(2000) }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('recovery.reconciled'), payload: z.object({ invocationId: idSchema, outcome: invocationStateSchema, reason: z.string() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal('run.resumed'), payload: empty }).strict()
]);
export type CarlsEvent = z.infer<typeof eventSchema>;
export type EventType = CarlsEvent['type'];
export type EventInput = { [T in EventType]: Omit<Extract<CarlsEvent, { type: T }>, keyof typeof envelope> }[EventType];
export interface EventCursor { runId: string; sequence: number }
export const jsonSchemaForTools = (): Record<string, unknown> => Object.fromEntries(toolArgumentsSchema.options.map(schema => {
  const name = schema.shape.tool.value;
  const json: Record<string, unknown> = { ...z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' }) };
  const properties: unknown = json.properties;
  if (properties && typeof properties === 'object') {
    const filtered = { ...properties } as Record<string, unknown>;
    delete filtered.tool;
    json.properties = filtered;
    json.required = (Array.isArray(json.required) ? json.required as string[] : []).filter(k => k !== 'tool');
  }
  return [name, json];
}));
export * from './config.js';
export * from './orchestration.js';
