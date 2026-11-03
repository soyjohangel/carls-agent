import { z } from 'zod';
const relativePathSchema = z.string().min(1).max(4096).refine(p => !p.startsWith('/') && !p.includes('\\') && !p.includes('\0') && p.split('/').every(s => s !== '..' && s !== ''), 'workspace-relative path required');
export const validationConfigSchema = z.object({
  executable: z.string().regex(/^\//), argv: z.array(z.string().max(4096)).max(32),
  timeoutMs: z.number().int().min(100).max(120_000).default(30_000),
  addressSpaceMb: z.number().int().min(256).max(4096).default(1536),
  cpuSeconds: z.number().int().min(1).max(60).default(10),
  maxProcesses: z.number().int().min(1).max(128).default(32),
  maxOutputBytes: z.number().int().min(1024).max(2_097_152).default(262_144),
  runtimeRoots: z.array(z.string().regex(/^\//)).max(4).default([])
}).strict();
export type ValidationConfig = z.infer<typeof validationConfigSchema>;
export const providerConfigSchema = z.object({
  baseUrl: z.url().default('https://api.openai.com/v1'), model: z.string().min(1).max(200),
  apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('CARLS_API_KEY'),
  maxOutputTokens: z.number().int().min(1).max(32_768).default(2048),
  contextWindow: z.number().int().positive().nullable().default(null)
}).strict();
export const configSchema = z.object({
  schemaVersion: z.literal(1), provider: providerConfigSchema,
  profiles: z.partialRecord(z.enum(['fast', 'balanced', 'deep', 'vision', 'local-private']), providerConfigSchema.partial()).default({}),
  validation: validationConfigSchema.nullable().default(null),
  policy: z.object({ denyPaths: z.array(relativePathSchema).max(100).default([]), askPaths: z.array(relativePathSchema).max(100).default([]) }).strict().default({ denyPaths: [], askPaths: [] }),
  limits: z.object({ maxTurns: z.number().int().min(1).max(40).default(12), maxToolCalls: z.number().int().min(1).max(100).default(30), maxDurationMs: z.number().int().min(1000).max(3_600_000).default(600_000), maxReportedTokens: z.number().int().min(1).max(2_000_000).default(100_000), providerTimeoutMs: z.number().int().min(1000).max(180_000).default(60_000) }).strict().default({ maxTurns: 12, maxToolCalls: 30, maxDurationMs: 600_000, maxReportedTokens: 100_000, providerTimeoutMs: 60_000 })
}).strict();
export type CarlsConfig = z.infer<typeof configSchema>;
export type ProfileName = 'fast' | 'balanced' | 'deep' | 'vision' | 'local-private';
export const jsonSchemaForConfig = (): Record<string, unknown> => z.toJSONSchema(configSchema, { target: 'draft-2020-12', io: 'input' });
