import { workerResultSchema, type ExecutionEvidence, type TaskSpec, type WorkerResult } from '@carls/contracts';
import { matches } from '@carls/policy';
import { isExecutedState, normalizeWorkerResult } from './evidence.js';
import type { EffectivePermissions } from './permissions.js';

// A worker's summary is prose. Prose is not evidence. This validator accepts a
// result only when its factual claims are backed by what the engine recorded and
// stay inside the permissions the worker actually had. Anything else is marked
// incomplete and must not be integrated.

export interface RejectionReason {
  code:
    | 'malformed'
    | 'task-mismatch'
    | 'role-mismatch'
    | 'unverified-invocation'
    | 'denied-invocation'
    | 'duplicate-command-claim'
    | 'tool-mismatch'
    | 'unverified-modification'
    | 'out-of-scope-modification'
    | 'unverified-test'
    | 'test-contradiction'
    | 'output-schema-violation'
    | 'completion-without-evidence'
    | 'failing-tests';
  detail: string;
}

export interface ValidationOutcome {
  /** Only true when the result may be integrated as-is. */
  accepted: boolean;
  /** State the engine should record. Never 'completed' when accepted is false. */
  state: 'completed' | 'partial' | 'blocked' | 'failed';
  reasons: RejectionReason[];
  result: WorkerResult | null;
}

/**
 * Minimal, dependency-free check of the JSON-Schema subset we advertise:
 * type, required and properties. Unknown keywords are ignored rather than
 * silently treated as satisfied for the whole document.
 */
function conforms(value: unknown, schema: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const type = schema['type'];
  if (type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['expected an object'];
    const record = value as Record<string, unknown>;
    const required = Array.isArray(schema['required']) ? schema['required'] as string[] : [];
    for (const key of required) if (!(key in record)) problems.push(`missing required property: ${key}`);
    const properties = schema['properties'];
    if (properties && typeof properties === 'object') {
      for (const [key, subschema] of Object.entries(properties as Record<string, unknown>)) {
        if (key in record && subschema && typeof subschema === 'object') {
          problems.push(...conforms(record[key], subschema as Record<string, unknown>).map(problem => `${key}: ${problem}`));
        }
      }
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) return ['expected an array'];
  } else if (type === 'string') {
    if (typeof value !== 'string') return ['expected a string'];
  } else if (type === 'number' || type === 'integer') {
    if (typeof value !== 'number') return ['expected a number'];
    if (type === 'integer' && !Number.isInteger(value)) return ['expected an integer'];
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') return ['expected a boolean'];
  }
  return problems;
}

export function validateWorkerResult(
  raw: unknown,
  spec: TaskSpec,
  evidence: ExecutionEvidence,
  effective: EffectivePermissions
): ValidationOutcome {
  // Read compatibility: legacy results cited an internal invocationId.
  const { value: normalized } = normalizeWorkerResult(raw, evidence);
  const parsed = workerResultSchema.safeParse(normalized);
  if (!parsed.success) {
    return {
      accepted: false,
      state: 'failed',
      reasons: [{ code: 'malformed', detail: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 1000) }],
      result: null
    };
  }

  const result = parsed.data;
  const reasons: RejectionReason[] = [];

  if (result.taskId !== spec.id) reasons.push({ code: 'task-mismatch', detail: `result claims task ${result.taskId}, expected ${spec.id}` });
  if (result.role !== spec.role) reasons.push({ code: 'role-mismatch', detail: `result claims role ${result.role}, spec role is ${spec.role}` });

  const byCallId = new Map(evidence.calls.map(call => [call.callId, call]));
  const claimed = new Set<string>();
  for (const command of result.commandsRun) {
    if (claimed.has(command.callId)) {
      reasons.push({ code: 'duplicate-command-claim', detail: `callId ${command.callId} is claimed more than once` });
      continue;
    }
    claimed.add(command.callId);

    const recorded = byCallId.get(command.callId);
    if (!recorded) {
      reasons.push({ code: 'unverified-invocation', detail: `callId ${command.callId} is not in the journal` });
    } else if (!isExecutedState(recorded.state)) {
      // A denied or never-executed proposal is not work performed.
      reasons.push({ code: 'denied-invocation', detail: `callId ${command.callId} was ${recorded.state}, never executed` });
    } else if (recorded.tool !== command.tool) {
      reasons.push({ code: 'tool-mismatch', detail: `callId ${command.callId} ran ${recorded.tool}, not ${command.tool}` });
    }

    if (!effective.tools.includes(command.tool)) {
      reasons.push({ code: 'unverified-invocation', detail: `claims tool ${command.tool}, which this worker was not granted` });
    }
  }

  const recordedFiles = new Set(evidence.modifiedFiles);
  for (const file of result.modifiedFiles) {
    if (!recordedFiles.has(file)) reasons.push({ code: 'unverified-modification', detail: `no recorded effect for ${file}` });
    if (!effective.modifiableFiles.some(pattern => matches(file, pattern))) {
      reasons.push({ code: 'out-of-scope-modification', detail: `${file} is outside the worker's effective write scope` });
    }
  }

  const recordedTests = new Map(evidence.tests.map(test => [test.name, test.status]));
  for (const test of result.tests) {
    const recorded = recordedTests.get(test.name);
    if (recorded === undefined) reasons.push({ code: 'unverified-test', detail: `no recorded result for test ${test.name}` });
    else if (recorded !== test.status) reasons.push({ code: 'test-contradiction', detail: `test ${test.name} reported ${test.status}, journal says ${recorded}` });
  }

  if (spec.outputSchema && result.state === 'completed') {
    const problems = conforms(result.output, spec.outputSchema);
    for (const problem of problems) reasons.push({ code: 'output-schema-violation', detail: problem });
  }

  if (result.state === 'completed') {
    // "Done" needs at least one recorded fact. A confident summary alone is not one.
    const hasEvidence = evidence.calls.some(call => isExecutedState(call.state)) || evidence.modifiedFiles.length > 0 || evidence.tests.length > 0;
    if (!hasEvidence) reasons.push({ code: 'completion-without-evidence', detail: 'completed claimed with an empty execution journal; the summary is not proof' });
    if (result.tests.some(test => test.status === 'failed')) reasons.push({ code: 'failing-tests', detail: 'completed claimed while a reported test failed' });
  }

  if (reasons.length > 0) {
    // Never upgrade a worker's own state, and never leave it 'completed'.
    const state = result.state === 'failed' ? 'failed' : result.state === 'blocked' ? 'blocked' : 'partial';
    return { accepted: false, state, reasons, result };
  }

  return { accepted: true, state: result.state, reasons: [], result };
}
