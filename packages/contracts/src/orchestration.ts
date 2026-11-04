import { z } from 'zod';

// Phase 3.1 contracts. These describe work handed to a specialist and the report
// that comes back. A report is a CLAIM, never proof: see validateWorkerResult in
// @carls/orchestration, which cross-checks every claim against recorded evidence.

const identifier = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

/** Workspace-relative pattern. Rejects traversal and absolute paths outright. */
export const resourcePatternSchema = z.string().min(1).max(500)
  .refine(value => !value.startsWith('/') && !value.split('/').includes('..') && !value.includes('\0') && !/^[A-Za-z]:/.test(value),
    'resource patterns must be workspace-relative and free of traversal');

export const agentRoleSchema = z.enum(['coordinator', 'worker', 'reviewer', 'integrator']);
export type AgentRole = z.infer<typeof agentRoleSchema>;

export const taskBudgetSchema = z.object({
  maxTurns: z.number().int().positive().max(1000),
  maxToolCalls: z.number().int().positive().max(10_000),
  maxWallMs: z.number().int().positive().max(86_400_000),
  maxTokens: z.number().int().positive().max(100_000_000)
}).strict();
export type TaskBudget = z.infer<typeof taskBudgetSchema>;

export const taskSpecSchema = z.object({
  id: identifier,
  runId: identifier,
  campaignId: identifier.nullable(),
  parentTaskId: identifier.nullable(),
  role: agentRoleSchema,
  objective: z.string().min(1).max(20_000),
  dependencies: z.array(identifier).max(64),
  inputs: z.record(z.string().max(200), z.string().max(20_000)),
  allowedResources: z.object({
    read: z.array(resourcePatternSchema).max(256),
    network: z.boolean()
  }).strict(),
  modifiableFiles: z.array(resourcePatternSchema).max(256),
  tools: z.array(z.enum(['fs.list', 'fs.read', 'fs.search', 'fs.patch', 'validation.run'])).max(16),
  budget: taskBudgetSchema,
  outputSchema: z.record(z.string(), z.unknown()).nullable(),
  doneCriterion: z.string().min(1).max(4000),
  blockingConditions: z.array(z.string().max(1000)).max(32)
}).strict();
export type TaskSpec = z.infer<typeof taskSpecSchema>;

export const workerResultStateSchema = z.enum(['completed', 'partial', 'blocked', 'failed']);
export type WorkerResultState = z.infer<typeof workerResultStateSchema>;

export const testOutcomeSchema = z.object({
  name: z.string().min(1).max(500),
  status: z.enum(['passed', 'failed', 'skipped']),
  detail: z.string().max(4000)
}).strict();

export const workerResultSchema = z.object({
  taskId: identifier,
  role: agentRoleSchema,
  state: workerResultStateSchema,
  summary: z.string().min(1).max(8000),
  artifacts: z.array(z.object({
    id: identifier, path: resourcePatternSchema, sha256: digest
  }).strict()).max(256),
  modifiedFiles: z.array(resourcePatternSchema).max(256),
  commandsRun: z.array(z.object({
    invocationId: identifier,
    tool: z.enum(['fs.list', 'fs.read', 'fs.search', 'fs.patch', 'validation.run']),
    argumentDigest: digest,
    exitCode: z.number().int().nullable()
  }).strict()).max(1000),
  tests: z.array(testOutcomeSchema).max(500),
  output: z.unknown().nullable(),
  sources: z.array(z.object({
    kind: z.enum(['file', 'url', 'command']),
    reference: z.string().min(1).max(2000),
    note: z.string().max(1000)
  }).strict()).max(256),
  risks: z.array(z.string().max(2000)).max(64),
  unverified: z.array(z.string().max(2000)).max(64),
  nextAction: z.string().min(1).max(4000)
}).strict();
export type WorkerResult = z.infer<typeof workerResultSchema>;

/**
 * What the engine actually recorded, independent of what the worker says.
 * Collected from the invocation journal and the effect journal, never from the
 * worker's own summary.
 */
export const executionEvidenceSchema = z.object({
  invocationIds: z.array(identifier).max(10_000),
  modifiedFiles: z.array(resourcePatternSchema).max(1000),
  tests: z.array(testOutcomeSchema).max(500)
}).strict();
export type ExecutionEvidence = z.infer<typeof executionEvidenceSchema>;

export const campaignStateSchema = z.enum(['planning', 'active', 'paused', 'cancelled', 'completed', 'failed']);
export type CampaignState = z.infer<typeof campaignStateSchema>;

export const campaignBudgetSchema = z.object({
  maxToolCalls: z.number().int().positive().nullable().default(null),
  maxTokens: z.number().int().positive().nullable().default(null),
  maxWallMs: z.number().int().positive().nullable().default(null),
  maxDiskBytes: z.number().int().positive().nullable().default(null)
}).strict();
export type CampaignBudget = z.infer<typeof campaignBudgetSchema>;
