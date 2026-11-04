import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { taskSpecSchema, agentRoleSchema, type TaskSpec } from '@carls/contracts';

// A coordinator plan is DATA produced by the coordinator run and persisted in its
// messages. It is never trusted: it is parsed, bounded and intersected with the
// run's permissions before any child task exists. A plan cannot grant itself
// tools, widen paths, or exceed the campaign's worker cap.

export const MAX_WAVES = 8;
export const MAX_PLAN_TASKS = 24;

/** One planned unit of work. Identity and campaign linkage are assigned by the engine. */
export const plannedTaskSchema = z.object({
  key: z.string().min(1).max(80).regex(/^[A-Za-z0-9._-]+$/),
  role: agentRoleSchema,
  objective: z.string().min(1).max(20_000),
  dependsOn: z.array(z.string().min(1).max(80)).max(24).default([]),
  tools: taskSpecSchema.shape.tools,
  modifiableFiles: taskSpecSchema.shape.modifiableFiles,
  read: z.array(z.string().min(1).max(500)).max(256).default([]),
  doneCriterion: z.string().min(1).max(4000),
  blockingConditions: z.array(z.string().max(1000)).max(32).default([])
}).strict();
export type PlannedTask = z.infer<typeof plannedTaskSchema>;

export const campaignPlanSchema = z.object({
  summary: z.string().min(1).max(8000),
  /** Ordered waves; every task in wave N may only depend on waves < N. */
  waves: z.array(z.object({
    tasks: z.array(plannedTaskSchema).min(1).max(8)
  }).strict()).min(1).max(MAX_WAVES),
  risks: z.array(z.string().max(2000)).max(32).default([]),
  /** Set when the coordinator concludes that code execution is required but unavailable. */
  executionBlocked: z.boolean().default(false)
}).strict();
export type CampaignPlan = z.infer<typeof campaignPlanSchema>;

export class PlanError extends Error {}

/**
 * Extract a JSON object from the coordinator's final message. Models wrap JSON in
 * prose or fences; we accept the first balanced object and nothing else. Fences
 * are stripped, but we never evaluate anything.
 */
export function extractPlanJson(text: string): unknown {
  const withoutFences = text.replace(/```(?:json)?/gi, '').trim();
  const start = withoutFences.indexOf('{');
  if (start === -1) throw new PlanError('coordinator produced no JSON object');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < withoutFences.length; index += 1) {
    const char = withoutFences[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(withoutFences.slice(start, index + 1)) as unknown; }
        catch { throw new PlanError('coordinator JSON is malformed'); }
      }
    }
  }
  throw new PlanError('coordinator JSON object is not balanced');
}

export interface MaterializedTask { spec: TaskSpec; wave: number; dependsOnKeys: string[] }

/**
 * Validate a plan and turn it into TaskSpecs. Throws PlanError with a concrete
 * reason rather than silently dropping work: a partially understood plan must not
 * become a partially executed campaign.
 */
export function compilePlan(raw: unknown, context: { campaignId: string; runId: string; coordinatorTaskId: string; workerLimit: number }): { plan: CampaignPlan; tasks: MaterializedTask[] } {
  const parsed = campaignPlanSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PlanError(`plan rejected: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 800)}`);
  }
  const plan = parsed.data;
  const all = plan.waves.flatMap(wave => wave.tasks);
  if (all.length > MAX_PLAN_TASKS) throw new PlanError(`plan declares ${String(all.length)} tasks, above the maximum of ${String(MAX_PLAN_TASKS)}`);

  const keys = new Set<string>();
  for (const task of all) {
    if (keys.has(task.key)) throw new PlanError(`duplicate task key: ${task.key}`);
    keys.add(task.key);
  }

  const waveOf = new Map<string, number>();
  plan.waves.forEach((wave, index) => { for (const task of wave.tasks) waveOf.set(task.key, index); });

  const tasks: MaterializedTask[] = [];
  plan.waves.forEach((wave, waveIndex) => {
    if (wave.tasks.length > context.workerLimit) {
      throw new PlanError(`wave ${String(waveIndex)} declares ${String(wave.tasks.length)} tasks, above the campaign worker limit of ${String(context.workerLimit)}`);
    }
    for (const planned of wave.tasks) {
      for (const dependency of planned.dependsOn) {
        if (!keys.has(dependency)) throw new PlanError(`task ${planned.key} depends on unknown key ${dependency}`);
        const dependencyWave = waveOf.get(dependency)!;
        if (dependencyWave >= waveIndex) throw new PlanError(`task ${planned.key} depends on ${dependency} in the same or a later wave`);
      }
      const spec: TaskSpec = {
        id: randomUUID(),
        runId: context.runId,
        campaignId: context.campaignId,
        // Every child is parented to the coordinator task, so depth is bounded by
        // the campaign's max_depth and descendants share the campaign budget.
        parentTaskId: context.coordinatorTaskId,
        role: planned.role,
        objective: planned.objective,
        dependencies: [],
        inputs: { key: planned.key },
        allowedResources: { read: planned.read, network: false },
        modifiableFiles: planned.modifiableFiles,
        tools: planned.tools,
        budget: { maxTurns: 12, maxToolCalls: 40, maxWallMs: 600_000, maxTokens: 200_000 },
        outputSchema: null,
        doneCriterion: planned.doneCriterion,
        blockingConditions: planned.blockingConditions
      };
      tasks.push({ spec: taskSpecSchema.parse(spec), wave: waveIndex, dependsOnKeys: planned.dependsOn });
    }
  });

  return { plan, tasks };
}
