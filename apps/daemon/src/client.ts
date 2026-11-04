import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { z } from 'zod';
import {
  API_VERSION, approvalListSchema, approvalResponseSchema, artifactListSchema, checkpointResponseSchema,
  budgetStatusSchema, errorResponseSchema, eventsPageSchema, healthSchema, invocationListSchema, runListSchema, runResponseSchema, taskListSchema,
  campaignStartedSchema, campaignListSchema, campaignResponseSchema, campaignTaskListSchema
} from '@carls/contracts/api';
import type { Approval, CarlsEvent, Run, Mode } from '@carls/contracts';
import type { ChangeModeRequest, ControlRequest, CreateRunRequest, ResolveApprovalRequest } from '@carls/contracts/api';
import { readEndpoint, type Endpoint } from './endpoint.js';
import { bootId, processAlive } from '@carls/tools';

// Typed client for the daemon API. Clients never open SQLite: every command is
// an HTTP request and every event arrives over SSE.

export class DaemonError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

export interface ClientOptions { endpoint: Endpoint; timeoutMs?: number }

export class DaemonClient {
  constructor(private readonly options: ClientOptions) {}
  static discover(stateDir: string): DaemonClient | null {
    const endpoint = readEndpoint(stateDir);
    if (!endpoint) return null;
    // A record left by a dead process, a previous boot, or a reused PID is not a
    // live daemon. Fall back to liveness only where identity is unreadable.
    if (!processAlive(endpoint.pid)) return null;
    const currentBoot = bootId();
    if (endpoint.bootId !== null && currentBoot !== null && endpoint.bootId !== currentBoot) return null;
    return new DaemonClient({ endpoint });
  }
  get endpoint(): Endpoint { return this.options.endpoint; }

  private call<T extends z.ZodTypeAny>(method: string, path: string, schema: T, body?: unknown, signal?: AbortSignal): Promise<z.infer<T>> {
    return new Promise((resolve, reject) => {
      const url = new URL(path, this.options.endpoint.url);
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = httpRequest({
        method, hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`,
        headers: {
          Authorization: `Bearer ${this.options.endpoint.token}`,
          Accept: 'application/json',
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        },
        timeout: this.options.timeoutMs ?? 30_000
      }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 32 * 1024 * 1024) { req.destroy(new Error('Response too large')); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown;
          try { parsed = JSON.parse(text); } catch { reject(new DaemonError('bad_response', `Non-JSON response (HTTP ${res.statusCode ?? 0})`, res.statusCode ?? 0)); return; }
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            const failure = errorResponseSchema.safeParse(parsed);
            reject(new DaemonError(failure.success ? failure.data.error.code : 'http_error', failure.success ? failure.data.error.message : text.slice(0, 500), status));
            return;
          }
          const result = schema.safeParse(parsed);
          if (!result.success) { reject(new DaemonError('contract_violation', result.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '), status)); return; }
          resolve(result.data);
        });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('Request timed out')));
      if (signal) { const abort = (): void => { req.destroy(new Error('Aborted')); }; signal.addEventListener('abort', abort, { once: true }); req.once('close', () => { signal.removeEventListener('abort', abort); }); }
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  async budget(runId: string): Promise<z.infer<typeof budgetStatusSchema>['data']> { return (await this.call('GET', `/v1/runs/${runId}/budget`, budgetStatusSchema)).data; }
  async increaseBudget(runId: string, body: { maxTurns?: number; maxToolCalls?: number; maxDurationMs?: number; maxReportedTokens?: number; actorId: string; reason: string }): Promise<Run> { return (await this.call('POST', `/v1/runs/${runId}/budget`, runResponseSchema, body)).data; }
  async steer(runId: string, instruction: string, actorId: string): Promise<Run> { return (await this.call('POST', `/v1/runs/${runId}/steer`, runResponseSchema, { instruction, actorId })).data; }
  async startCampaign(body: { objective: string; mode: Mode; budget?: { maxToolCalls?: number; maxTokens?: number; maxWallMs?: number }; workerLimit?: number }): Promise<z.infer<typeof campaignStartedSchema>['data']> {
    return (await this.call('POST', '/v1/campaigns', campaignStartedSchema, body)).data;
  }
  async campaigns(): Promise<z.infer<typeof campaignListSchema>['data']['campaigns']> { return (await this.call('GET', '/v1/campaigns', campaignListSchema)).data.campaigns; }
  async campaign(campaignId: string): Promise<z.infer<typeof campaignResponseSchema>['data']> { return (await this.call('GET', `/v1/campaigns/${encodeURIComponent(campaignId)}`, campaignResponseSchema)).data; }
  async campaignTasks(campaignId: string): Promise<z.infer<typeof campaignTaskListSchema>['data']['tasks']> { return (await this.call('GET', `/v1/campaigns/${encodeURIComponent(campaignId)}/tasks`, campaignTaskListSchema)).data.tasks; }
  async campaignControl(campaignId: string, body: { action: 'pause' | 'resume' | 'cancel'; actorId: string; reason: string }): Promise<z.infer<typeof campaignResponseSchema>['data']> {
    return (await this.call('POST', `/v1/campaigns/${encodeURIComponent(campaignId)}/control`, campaignResponseSchema, body)).data;
  }
  async campaignBudget(campaignId: string, body: { maxToolCalls?: number; maxTokens?: number; maxWallMs?: number; actorId: string; reason: string }): Promise<z.infer<typeof campaignResponseSchema>['data']> {
    return (await this.call('POST', `/v1/campaigns/${encodeURIComponent(campaignId)}/budget`, campaignResponseSchema, body)).data;
  }
  async tasks(): Promise<z.infer<typeof taskListSchema>['data']> { return (await this.call('GET', '/v1/tasks', taskListSchema)).data; }
  async health(): Promise<z.infer<typeof healthSchema>['data']> { return (await this.call('GET', '/v1/health', healthSchema)).data; }
  async createRun(request: CreateRunRequest): Promise<Run> { return (await this.call('POST', '/v1/runs', runResponseSchema, request)).data; }
  async listRuns(): Promise<Run[]> { return (await this.call('GET', '/v1/runs', runListSchema)).data.runs; }
  async run(runId: string): Promise<Run> { return (await this.call('GET', `/v1/runs/${encodeURIComponent(runId)}`, runResponseSchema)).data; }
  async control(runId: string, request: ControlRequest): Promise<Run> { return (await this.call('POST', `/v1/runs/${encodeURIComponent(runId)}/control`, runResponseSchema, request)).data; }
  async changeMode(runId: string, request: ChangeModeRequest): Promise<Run> { return (await this.call('POST', `/v1/runs/${encodeURIComponent(runId)}/mode`, runResponseSchema, request)).data; }
  async approvals(runId?: string): Promise<(Approval & { expired: boolean })[]> {
    const path = runId === undefined ? '/v1/approvals?all=true' : `/v1/runs/${encodeURIComponent(runId)}/approvals`;
    return (await this.call('GET', path, approvalListSchema)).data.approvals;
  }
  async resolveApproval(approvalId: string, request: ResolveApprovalRequest): Promise<Approval> { return (await this.call('POST', `/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, approvalResponseSchema, request)).data; }
  async invocations(runId: string): Promise<z.infer<typeof invocationListSchema>['data']['invocations']> { return (await this.call('GET', `/v1/runs/${encodeURIComponent(runId)}/invocations`, invocationListSchema)).data.invocations; }
  async artifacts(runId: string): Promise<z.infer<typeof artifactListSchema>['data']['artifacts']> { return (await this.call('GET', `/v1/runs/${encodeURIComponent(runId)}/artifacts`, artifactListSchema)).data.artifacts; }
  async checkpoint(runId: string): Promise<z.infer<typeof checkpointResponseSchema>['data']> { return (await this.call('GET', `/v1/runs/${encodeURIComponent(runId)}/checkpoint`, checkpointResponseSchema)).data; }
  async events(runId: string, after = 0, limit = 1000): Promise<z.infer<typeof eventsPageSchema>['data']> {
    return (await this.call('GET', `/v1/runs/${encodeURIComponent(runId)}/events?after=${after}&limit=${limit}`, eventsPageSchema)).data;
  }

  /**
   * Attach to the durable event stream. Reconnects with Last-Event-ID and
   * de-duplicates by per-run sequence. Disconnecting never cancels the run.
   */
  async *attach(runId: string, after = 0, signal?: AbortSignal): AsyncGenerator<CarlsEvent> {
    const url = new URL(`/v1/runs/${encodeURIComponent(runId)}/stream?after=${after}`, this.options.endpoint.url);
    let cursor = after;
    const seen = new Set<number>();
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest({
        hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method: 'GET',
        headers: { Authorization: `Bearer ${this.options.endpoint.token}`, Accept: 'text/event-stream', 'Last-Event-ID': String(after) }
      }, resolve);
      req.on('error', reject);
      if (signal) { const abort = (): void => { req.destroy(new Error('Aborted')); }; signal.addEventListener('abort', abort, { once: true }); req.once('close', () => { signal.removeEventListener('abort', abort); }); }
      req.end();
    });
    if (response.statusCode !== 200) { response.resume(); throw new DaemonError('stream_rejected', `SSE request rejected (HTTP ${response.statusCode ?? 0})`, response.statusCode ?? 0); }
    let buffer = '';
    try {
      for await (const chunk of response) {
        buffer += (chunk as Buffer).toString('utf8');
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const name = /^event: (.+)$/m.exec(frame)?.[1] ?? 'message';
          const data = /^data: (.*)$/ms.exec(frame)?.[1];
          if (name === 'event' && data !== undefined) {
            const event = JSON.parse(data) as CarlsEvent;
            if (event.sequence > cursor && !seen.has(event.sequence)) { seen.add(event.sequence); cursor = event.sequence; yield event; }
          } else if (name === 'gone') {
            throw new DaemonError('stream_gone', data ?? 'stream closed', 410);
          }
          boundary = buffer.indexOf('\n\n');
        }
        if (signal?.aborted === true) break;
      }
    } finally { response.destroy(); }
  }
}

export { API_VERSION };
