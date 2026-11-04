import { z } from 'zod';
import { idSchema, modeSchema, runSchema, approvalSchema, artifactSchema, toolInvocationSchema, eventSchema, checkpointSchema, checkpointManifestSchema } from './index.js';
import { campaignStateSchema, campaignBudgetSchema, persistedReviewSchema } from './orchestration.js';

// Versioned HTTP contract between the daemon and any client. The CLI is a client:
// it never opens SQLite. Every request and response body is validated here.
export const API_VERSION = 1;
export const apiVersionSchema = z.literal(API_VERSION);

const envelope = { apiVersion: apiVersionSchema } as const;

export const errorResponseSchema = z.object({
  ...envelope,
  ok: z.literal(false),
  error: z.object({ code: z.string().max(64), message: z.string().max(2000) }).strict()
}).strict();
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

export const ok = <T extends z.ZodTypeAny>(data: T) => z.object({ ...envelope, ok: z.literal(true), data }).strict();

export const healthSchema = ok(z.object({
  status: z.literal('ok'),
  pid: z.number().int().positive(),
  bootId: z.string().nullable(),
  startedAt: z.string(),
  uptimeMs: z.number().nonnegative(),
  workspace: z.string(),
  stateDir: z.string(),
  platform: z.string(),
  node: z.string(),
  phase: z.literal(2),
  acceptingWork: z.boolean(),
  activeRuns: z.number().int().nonnegative(),
  liveProviderVerified: z.literal(false)
}).strict());
export type Health = z.infer<typeof healthSchema>['data'];

export const createRunRequestSchema = z.object({
  objective: z.string().min(1).max(20_000),
  mode: modeSchema.default('ask'),
  profile: z.enum(['fast', 'balanced', 'deep']).optional(),
  detach: z.boolean().default(true),
  budget: z.object({
    maxTurns: z.number().int().min(1).max(40).optional(),
    maxToolCalls: z.number().int().min(1).max(100).optional(),
    maxDurationMs: z.number().int().min(1000).max(3_600_000).optional(),
    maxReportedTokens: z.number().int().min(1).max(2_000_000).optional()
  }).strict().optional()
}).strict();
export type CreateRunRequest = z.infer<typeof createRunRequestSchema>;

export const runResponseSchema = ok(runSchema);
export const runListSchema = ok(z.object({ runs: z.array(runSchema), activeRunIds: z.array(idSchema) }).strict());
export const approvalListSchema = ok(z.object({
  approvals: z.array(approvalSchema.extend({ expired: z.boolean() }).strict())
}).strict());
export const invocationListSchema = ok(z.object({ invocations: z.array(toolInvocationSchema) }).strict());
export const artifactListSchema = ok(z.object({ artifacts: z.array(artifactSchema) }).strict());
export const checkpointResponseSchema = ok(z.object({
  checkpoint: checkpointSchema, manifest: checkpointManifestSchema
}).strict().nullable());

export const resolveApprovalRequestSchema = z.object({
  decision: z.enum(['allow', 'deny']),
  scope: z.enum(['once', 'run', 'workspace']).default('once'),
  actorId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:@-]+$/),
  explanation: z.string().max(2000).nullable().default(null),
  ttlMinutes: z.number().int().min(1).max(1440).default(15)
}).strict();
export type ResolveApprovalRequest = z.infer<typeof resolveApprovalRequestSchema>;
export const approvalResponseSchema = ok(approvalSchema);

export const controlRequestSchema = z.object({
  action: z.enum(['pause', 'cancel', 'resume']),
  actorId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:@-]+$/)
}).strict();
export type ControlRequest = z.infer<typeof controlRequestSchema>;

export const increaseBudgetRequestSchema = z.object({
  maxTurns: z.number().int().min(1).max(40).optional(),
  maxToolCalls: z.number().int().min(1).max(100).optional(),
  maxDurationMs: z.number().int().min(1000).max(3_600_000).optional(),
  maxReportedTokens: z.number().int().min(1).max(2_000_000).optional(),
  actorId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:@-]+$/),
  reason: z.string().min(1).max(2000)
}).strict();

export const steerRequestSchema = z.object({
  instruction: z.string().min(1).max(20_000),
  actorId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:@-]+$/)
}).strict();

export const budgetStatusSchema = ok(z.object({
  statuses: z.array(z.object({
    dimension: z.enum(['turns', 'toolCalls', 'durationMs', 'reportedTokens', 'processes', 'diskBytes']),
    used: z.number().nonnegative(), limit: z.number().nullable(), ratio: z.number().nullable(),
    state: z.enum(['ok', 'warning', 'exhausted', 'unlimited'])
  }).strict()),
  costUsd: z.number().nullable(),
  costKnown: z.boolean(),
  costNote: z.string()
}).strict());

export const changeModeRequestSchema = z.object({
  mode: modeSchema,
  actorId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:@-]+$/),
  reason: z.string().min(1).max(2000)
}).strict();
export type ChangeModeRequest = z.infer<typeof changeModeRequestSchema>;

export const eventsQuerySchema = z.object({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(10_000).default(1000)
}).strict();
export const eventsPageSchema = ok(z.object({
  events: z.array(eventSchema),
  cursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  /** True when the requested cursor predates retained history and a snapshot was sent instead. */
  snapshot: z.boolean()
}).strict());

export const taskListSchema = ok(z.object({
  tasks: z.array(z.object({
    id: idSchema, runId: idSchema,
    state: z.enum(['pending', 'running', 'completed', 'blocked', 'failed', 'cancelled']),
    priority: z.number().int(), attempts: z.number().int().nonnegative(), maxAttempts: z.number().int().positive(),
    notBefore: z.number().nullable(), leaseId: z.string().nullable(),
    dependencies: z.array(idSchema)
  }).strict()),
  activeWorkers: z.number().int().nonnegative(),
  maxConcurrentWorkers: z.number().int().min(1).max(3)
}).strict());

export const runIdParamSchema = z.object({ runId: idSchema }).strict();
export const approvalIdParamSchema = z.object({ approvalId: idSchema }).strict();
export const artifactIdParamSchema = z.object({ artifactId: idSchema }).strict();

/** SSE frame contract. `id` is the per-run monotonic sequence used for Last-Event-ID. */
export const sseEventNameSchema = z.enum(['event', 'heartbeat', 'snapshot', 'gone']);
export interface SseFrame { name: z.infer<typeof sseEventNameSchema>; id?: number; data: unknown }

export const jsonSchemaForApi = (): Record<string, unknown> => ({
  apiVersion: API_VERSION,
  createRun: z.toJSONSchema(createRunRequestSchema, { target: 'draft-2020-12', io: 'input' }),
  resolveApproval: z.toJSONSchema(resolveApprovalRequestSchema, { target: 'draft-2020-12', io: 'input' }),
  control: z.toJSONSchema(controlRequestSchema, { target: 'draft-2020-12', io: 'input' }),
  changeMode: z.toJSONSchema(changeModeRequestSchema, { target: 'draft-2020-12', io: 'input' })
});

// ---- Campaigns (Phase 3.1b) ----

export const startCampaignRequestSchema = z.object({
  objective: z.string().min(1).max(20_000),
  mode: modeSchema,
  budget: z.object({
    maxToolCalls: z.number().int().positive().nullable().optional(),
    maxTokens: z.number().int().positive().nullable().optional(),
    maxWallMs: z.number().int().positive().nullable().optional(),
    maxDiskBytes: z.number().int().positive().nullable().optional()
  }).strict().optional(),
  workerLimit: z.number().int().min(1).max(3).optional()
}).strict();
export type StartCampaignRequest = z.infer<typeof startCampaignRequestSchema>;

export const campaignBudgetStatusSchema = z.object({
  dimension: z.enum(['toolCalls', 'tokens', 'wallMs', 'diskBytes']),
  used: z.number(), limit: z.number().nullable(), ratio: z.number().nullable(),
  state: z.enum(['ok', 'warning', 'exhausted', 'unlimited'])
}).strict();

export const campaignViewSchema = z.object({
  id: idSchema,
  state: campaignStateSchema,
  objective: z.string(),
  mode: modeSchema,
  coordinatorRunId: idSchema,
  pauseReason: z.string().nullable(),
  workerLimit: z.number().int(),
  activeSpecialists: z.number().int(),
  globalSpecialistLimit: z.number().int(),
  budget: campaignBudgetSchema,
  budgetStatus: z.object({
    statuses: z.array(campaignBudgetStatusSchema),
    exhausted: z.array(z.enum(['toolCalls', 'tokens', 'wallMs', 'diskBytes'])),
    costUsd: z.number().nullable(),
    costKnown: z.boolean()
  }).strict(),
  executionBlocked: z.boolean(),
  executionBlockedReason: z.string().nullable(),
  budgetNotes: z.array(z.object({ taskId: idSchema, reason: z.string(), at: z.string() }).strict()),
  reviews: z.array(persistedReviewSchema),
  createdAt: z.string()
}).strict();

export const campaignStartedSchema = ok(z.object({
  campaignId: idSchema, coordinatorRunId: idSchema, state: campaignStateSchema
}).strict());
export const campaignResponseSchema = ok(campaignViewSchema);
export const campaignListSchema = ok(z.object({ campaigns: z.array(campaignViewSchema) }).strict());

export const campaignControlRequestSchema = z.object({
  action: z.enum(['pause', 'resume', 'cancel']),
  actorId: z.string().min(1).max(200),
  reason: z.string().min(1).max(2000)
}).strict();
export type CampaignControlRequest = z.infer<typeof campaignControlRequestSchema>;

export const campaignBudgetRequestSchema = z.object({
  maxToolCalls: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  maxWallMs: z.number().int().positive().optional(),
  maxDiskBytes: z.number().int().positive().optional(),
  actorId: z.string().min(1).max(200),
  reason: z.string().min(1).max(2000)
}).strict();

export const campaignTaskListSchema = ok(z.object({
  tasks: z.array(z.object({
    taskId: idSchema, runId: idSchema,
    role: z.enum(['coordinator', 'worker', 'reviewer', 'integrator']),
    state: z.enum(['pending', 'running', 'completed', 'blocked', 'failed', 'cancelled']),
    wave: z.number().int(), dependencies: z.array(idSchema), objective: z.string(),
    validation: z.object({
      accepted: z.boolean(),
      state: z.string(),
      reasons: z.array(z.object({ code: z.string(), detail: z.string() }).strict()),
      evidence: z.object({
        invocations: z.number().int(),
        modifiedFiles: z.array(z.string()),
        tests: z.array(z.object({
          name: z.string(), status: z.enum(['passed', 'failed', 'skipped']), detail: z.string()
        }).strict())
      }).strict()
    }).strict().nullable(),
    childBudget: z.object({
      maxTurns: z.number().int(), maxToolCalls: z.number().int(),
      maxDurationMs: z.number().int(), maxReportedTokens: z.number().int()
    }).strict().nullable()
  }).strict())
}).strict());

export const campaignIdParamSchema = z.object({ campaignId: idSchema }).strict();
