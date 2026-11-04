import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  API_VERSION, approvalIdParamSchema, artifactIdParamSchema, increaseBudgetRequestSchema, steerRequestSchema, changeModeRequestSchema, controlRequestSchema,
  createRunRequestSchema, eventsQuerySchema, resolveApprovalRequestSchema, runIdParamSchema,
  startCampaignRequestSchema, campaignControlRequestSchema, campaignBudgetRequestSchema, campaignIdParamSchema
} from '@carls/contracts/api';
import type { CarlsEvent } from '@carls/contracts';
import type { DaemonRuntime } from './runtime.js';

// The daemon is the only writer. This HTTP surface accepts commands and streams
// events; it never evaluates policy itself and never trusts client-supplied
// identity for anything but attribution.

export interface ServerOptions { runtime: DaemonRuntime; token: string; logger?: boolean }

const failure = (reply: FastifyReply, status: number, code: string, message: string): FastifyReply =>
  reply.status(status).send({ apiVersion: API_VERSION, ok: false, error: { code, message: message.slice(0, 2000) } });

const success = <T>(data: T): { apiVersion: number; ok: true; data: T } => ({ apiVersion: API_VERSION, ok: true, data });

function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided); const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> { return schema.parse(value); }

export function buildServer(options: ServerOptions): FastifyInstance {
  const { runtime, token } = options;
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 256 * 1024, trustProxy: false });

  // No CORS: a browser page must not be able to drive a local agent daemon.
  app.addHook('onRequest', (request, reply, done) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'no-store');
    if (request.headers.origin !== undefined) { void failure(reply, 403, 'origin_rejected', 'Cross-origin requests are not accepted'); done(); return; }
    const header = request.headers.authorization;
    const provided = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
    if (provided.length === 0 || !tokenMatches(provided, token)) { void failure(reply, 401, 'unauthorized', 'A valid local bearer token is required'); done(); return; }
    done();
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) { void failure(reply, 400, 'invalid_request', error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')); return; }
    const message = error instanceof Error ? error.message : 'Unknown error';
    const notFound = /record not found/i.test(message);
    const conflict = /already resolved|already terminal|owned by another|not accepting/i.test(message);
    request.log.debug({ err: error }, 'request failed');
    void failure(reply, notFound ? 404 : conflict ? 409 : 400, notFound ? 'not_found' : conflict ? 'conflict' : 'request_failed', message);
  });

  app.get('/v1/health', () => success(runtime.health()));
  app.get('/v1/tasks', () => success(runtime.taskQueue()));

  // ---- Campaigns: same bearer auth, same strict validation, no new trust path ----
  app.post('/v1/campaigns', (request) => {
    const body = parse(startCampaignRequestSchema, request.body);
    return success(runtime.startCampaign({
      objective: body.objective, mode: body.mode,
      ...(body.budget === undefined ? {} : { budget: body.budget }),
      ...(body.workerLimit === undefined ? {} : { workerLimit: body.workerLimit })
    }));
  });
  app.get('/v1/campaigns', () => success({ campaigns: runtime.campaignList() }));
  app.get('/v1/campaigns/:campaignId', request => success(runtime.campaignStatus(parse(campaignIdParamSchema, request.params).campaignId)));
  app.get('/v1/campaigns/:campaignId/tasks', request => success({ tasks: runtime.campaignTasks(parse(campaignIdParamSchema, request.params).campaignId) }));
  app.post('/v1/campaigns/:campaignId/control', (request) => {
    const { campaignId } = parse(campaignIdParamSchema, request.params);
    const body = parse(campaignControlRequestSchema, request.body);
    if (body.action === 'pause') return success(runtime.pauseCampaign(campaignId, `${body.reason} (by ${body.actorId})`));
    if (body.action === 'cancel') return success(runtime.cancelCampaign(campaignId, `${body.reason} (by ${body.actorId})`));
    return success(runtime.resumeCampaign(campaignId));
  });
  app.post('/v1/campaigns/:campaignId/budget', (request) => {
    const { campaignId } = parse(campaignIdParamSchema, request.params);
    const { actorId, reason, ...changes } = parse(campaignBudgetRequestSchema, request.body);
    return success(runtime.increaseCampaignBudget(campaignId, changes, actorId, reason));
  });


  app.post('/v1/runs', async (request, reply) => {
    const body = parse(createRunRequestSchema, request.body);
    const run = await runtime.createRun(body);
    return reply.status(201).send(success(run));
  });

  app.get('/v1/runs', (request) => {
    const query = parse(z.object({ state: z.string().max(32).optional() }).strict(), request.query);
    const runs = runtime.listRuns();
    return success({ runs: query.state ? runs.filter(run => run.state === query.state) : runs, activeRunIds: runtime.activeRunIds() });
  });

  app.get('/v1/runs/:runId', request => success(runtime.getRun(parse(runIdParamSchema, request.params).runId)));

  app.post('/v1/runs/:runId/control', async (request) => {
    const { runId } = parse(runIdParamSchema, request.params);
    const body = parse(controlRequestSchema, request.body);
    return success(await runtime.control(runId, body));
  });

  app.post('/v1/runs/:runId/mode', (request) => {
    const { runId } = parse(runIdParamSchema, request.params);
    const body = parse(changeModeRequestSchema, request.body);
    return success(runtime.changeMode(runId, body));
  });

  app.get('/v1/runs/:runId/approvals', (request) => {
    const { runId } = parse(runIdParamSchema, request.params);
    return success({ approvals: runtime.approvals(runId).map(approval => ({ ...approval, expired: Date.parse(approval.expiresAt) <= Date.now() })) });
  });

  app.get('/v1/approvals', (request) => {
    const query = parse(z.object({ all: z.enum(['true', 'false']).default('false') }).strict(), request.query);
    const approvals = runtime.approvals().filter(approval => query.all === 'true' || approval.state === 'pending');
    return success({ approvals: approvals.map(approval => ({ ...approval, expired: Date.parse(approval.expiresAt) <= Date.now() })) });
  });

  app.post('/v1/approvals/:approvalId/resolve', async (request) => {
    const { approvalId } = parse(approvalIdParamSchema, request.params);
    const body = parse(resolveApprovalRequestSchema, request.body);
    return success(await runtime.resolveApproval(approvalId, body));
  });

  app.get('/v1/runs/:runId/budget', request => success(runtime.budgetStatus(parse(runIdParamSchema, request.params).runId)));
  app.post('/v1/runs/:runId/budget', (request) => {
    const { runId } = parse(runIdParamSchema, request.params);
    return success(runtime.increaseBudget(runId, parse(increaseBudgetRequestSchema, request.body)));
  });
  app.post('/v1/runs/:runId/steer', (request) => {
    const { runId } = parse(runIdParamSchema, request.params);
    const body = parse(steerRequestSchema, request.body);
    return success(runtime.steer(runId, body.instruction, body.actorId));
  });
  app.get('/v1/runs/:runId/invocations', request => success({ invocations: runtime.invocations(parse(runIdParamSchema, request.params).runId) }));
  app.get('/v1/runs/:runId/artifacts', request => success({ artifacts: runtime.artifacts(parse(runIdParamSchema, request.params).runId) }));
  app.get('/v1/runs/:runId/checkpoint', request => success(runtime.checkpoint(parse(runIdParamSchema, request.params).runId)));

  app.get('/v1/artifacts/:artifactId', (request, reply) => {
    const { artifactId } = parse(artifactIdParamSchema, request.params);
    const { artifact, content } = runtime.readArtifact(artifactId);
    return reply.type(artifact.mediaType).send(content);
  });

  app.get('/v1/runs/:runId/events', (request) => {
    const { runId } = parse(runIdParamSchema, request.params);
    const query = parse(eventsQuerySchema, request.query);
    return success(runtime.eventPage(runId, query.after, query.limit));
  });

  // SSE. `id` is the per-run sequence; Last-Event-ID resumes without duplicates.
  app.get('/v1/runs/:runId/stream', (request, reply) => {
    const { runId } = parse(runIdParamSchema, request.params);
    const query = parse(z.object({ after: z.coerce.number().int().nonnegative().optional() }).strict(), request.query);
    const header = request.headers['last-event-id'];
    const headerCursor = typeof header === 'string' && /^\d+$/.test(header) ? Number(header) : undefined;
    const cursor = query.after ?? headerCursor ?? 0;
    void streamEvents(runtime, runId, cursor, request, reply);
  });

  return app;
}

async function streamEvents(runtime: DaemonRuntime, runId: string, cursor: number, request: FastifyRequest, reply: FastifyReply): Promise<void> {
  runtime.getRun(runId); // 404 for unknown runs before switching to a raw stream
  const controller = new AbortController();
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  // A disconnected client must never cancel the run; it only ends this stream.
  const close = (): void => controller.abort();
  request.raw.on('close', close);
  reply.raw.on('close', close);

  const write = (name: string, data: unknown, id?: number): boolean => {
    if (reply.raw.destroyed) return false;
    const lines = `${id === undefined ? '' : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    return reply.raw.write(lines);
  };

  const heartbeat = setInterval(() => { write('heartbeat', { at: new Date().toISOString() }); }, 15_000);
  runtime.registerStream(controller);
  try {
    write('snapshot', { runId, cursor, run: runtime.getRun(runId) });
    let last = cursor;
    for await (const event of runtime.eventStream(runId, cursor, controller.signal)) {
      if (controller.signal.aborted) break;
      last = event.sequence;
      const flushed = write('event', event satisfies CarlsEvent, event.sequence);
      // Documented backpressure: a client that cannot keep up is disconnected
      // with an explicit marker rather than blocking the daemon event loop.
      if (!flushed && reply.raw.writableLength > 1024 * 1024) {
        write('gone', { reason: 'slow_consumer', cursor: last });
        break;
      }
      if (runtime.isTerminal(runId) && runtime.pendingEventCount(runId, last) === 0) break;
    }
  } catch (error) {
    if (!controller.signal.aborted) write('gone', { reason: 'stream_error', message: error instanceof Error ? error.message.slice(0, 500) : 'unknown', cursor });
  } finally {
    clearInterval(heartbeat);
    runtime.unregisterStream(controller);
    request.raw.off('close', close);
    reply.raw.off('close', close);
    if (!reply.raw.destroyed) reply.raw.end();
  }
}
