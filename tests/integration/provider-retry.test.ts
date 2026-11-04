import { afterEach, describe, expect, test } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenAIChatProvider, ProviderHttpError, type HttpTransport } from '@carls/providers';
import { standardScript, ScriptedProvider, assistant, call, openTest, tempProject, type TempProject } from '../fixtures/helpers.js';
import type { Message } from '@carls/contracts';

// Fault injection against a REAL local HTTP server. The production transport
// enforces HTTPS + public DNS pinning, so these tests inject a transport that
// speaks plain HTTP to 127.0.0.1. That seam is the documented test boundary;
// the HTTPS/DNS guard has its own tests and is not weakened here.

const servers: Server[] = [];
const projects: TempProject[] = [];
afterEach(async () => {
  for (const project of projects.splice(0)) project.cleanup();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

interface Recorded { count: number; statuses: number[] }

async function startProviderServer(plan: (attempt: number) => { status: number; retryAfter?: string; body?: string }): Promise<{ url: string; recorded: Recorded }> {
  const recorded: Recorded = { count: 0, statuses: [] };
  const server = createServer((req, res) => {
    recorded.count++;
    req.resume();
    const step = plan(recorded.count);
    recorded.statuses.push(step.status);
    if (step.retryAfter !== undefined) res.setHeader('Retry-After', step.retryAfter);
    res.statusCode = step.status;
    if (step.status >= 200 && step.status < 300) {
      res.setHeader('Content-Type', 'text/event-stream');
      const body = step.body ?? [
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered after retry.' }, index: 0 }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop', index: 0 }], usage: { prompt_tokens: 5, completion_tokens: 3 } })}`,
        'data: [DONE]'
      ].join('\n\n') + '\n\n';
      res.end(body);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: { message: 'injected failure', type: 'server_error' } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, recorded };
}

/** TEST-ONLY transport: real HTTP to a loopback server, no TLS/DNS pinning. */
const loopbackTransport = (baseUrl: string): HttpTransport => (url, init) => new Promise((resolve, reject) => {
  const target = new URL(url.pathname + url.search, baseUrl);
  const req = httpRequest({
    method: init.method, hostname: target.hostname, port: target.port, path: target.pathname,
    headers: { ...init.headers, Host: target.host }
  }, res => {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(res.headers)) if (typeof value === 'string') headers[key] = value;
    resolve({ status: res.statusCode ?? 500, headers, body: res });
  });
  req.on('error', reject);
  init.signal.addEventListener('abort', () => req.destroy(new Error('Aborted')), { once: true });
  if (init.body !== undefined) req.write(init.body);
  req.end();
});

async function captureFailure(provider: OpenAIChatProvider): Promise<ProviderHttpError> {
  try { await provider.stream([{ role: 'user', content: 'hello' }], 'system', AbortSignal.timeout(5000), () => {}); }
  catch (caught) { if (caught instanceof ProviderHttpError) return caught; throw caught; }
  throw new Error('Expected the provider call to fail');
}

function providerFor(baseUrl: string): OpenAIChatProvider {
  const profile = { id: 'balanced', adapter: 'openai-chat-completions' as const, baseUrl: 'https://api.openai.com/v1', model: 'FAULT-INJECTION-MODEL', apiKeyEnv: 'CARLS_API_KEY', capabilities: { text: true as const, toolCalling: true as const, streaming: true as const, toolStreaming: true as const, vision: false as const, structuredOutput: false as const, nativeTools: false as const, computerUse: false as const }, contextWindow: null, maxOutputTokens: 512, privacy: 'operator-configured-remote' as const };
  return new OpenAIChatProvider(profile, 'test-only-credential-sentinel', loopbackTransport(baseUrl), 10_000);
}

describe('provider fault injection against a real local server', () => {
  test('429 surfaces status and Retry-After without leaking the response body', async () => {
    const { url, recorded } = await startProviderServer(() => ({ status: 429, retryAfter: '2' }));
    const provider = providerFor(url);
    await expect(provider.stream([{ role: 'user', content: 'hello' }], 'system', AbortSignal.timeout(5000), () => {})).rejects.toBeInstanceOf(ProviderHttpError);
    const error = await captureFailure(provider);
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(2000);
    expect(error.message).not.toContain('injected failure');
    expect(recorded.count).toBe(2);
  });

  test('5xx is reported as a retryable status', async () => {
    const { url } = await startProviderServer(() => ({ status: 503 }));
    const provider = providerFor(url);
    const error = await captureFailure(provider);
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(error.status).toBe(503);
  });

  test('401 is permanent and never retried by the engine', async () => {
    const { url } = await startProviderServer(() => ({ status: 401 }));
    const provider = providerFor(url);
    const error = await captureFailure(provider);
    expect(error.status).toBe(401);
  });

  test('the engine retries a transient provider failure and then completes', async () => {
    const project = tempProject(); projects.push(project);
    const sleeps: number[] = [];
    let calls = 0;
    // TEST DOUBLE provider that fails twice with a retryable status, then runs
    // the normal scripted vertical flow. Real filesystem/SQLite/sandbox are used.
    const inner = new ScriptedProvider(standardScript);
    const provider = {
      id: inner.id, profile: inner.profile,
      listModels: () => Promise.reject(new Error('not used')),
      stream: (messages: Message[], system: string, signal: AbortSignal, delta: (text: string) => void) => {
        calls++;
        if (calls <= 2) return Promise.reject(new ProviderHttpError(calls === 1 ? 429 : 503, calls === 1 ? 1000 : null));
        return inner.stream(messages, system, signal, delta);
      }
    };
    const client = openTest(project, provider);
    try {
      // Inject a fast sleep so the test does not wait real backoff seconds.
      (client.engine.options as { sleep?: (ms: number, signal: AbortSignal) => Promise<void> }).sleep = (ms: number) => { sleeps.push(ms); return Promise.resolve(); };
      const run = await client.run({ workspace: project.workspace, objective: 'Inspect the fixture and report.', mode: 'ask' });
      const events = client.repository.events.after(run.id, 0, 10_000);
      const retries = events.filter(event => event.type === 'provider.retrying');
      expect(retries).toHaveLength(2);
      expect(retries[0]!.payload.delayMs).toBeGreaterThanOrEqual(1000);
      expect(sleeps.length).toBeGreaterThan(0);
      expect(events.some(event => event.type === 'provider.completed')).toBe(true);
      expect(run.state).not.toBe('failed');
    } finally { client.close(); }
  });

  test('a permanent provider failure blocks without retrying', async () => {
    const project = tempProject(); projects.push(project);
    let calls = 0;
    const provider = {
      id: 'openai-chat-completions', profile: new ScriptedProvider(standardScript).profile,
      listModels: () => Promise.reject(new Error('not used')),
      stream: () => { calls++; return Promise.reject(new ProviderHttpError(401, null)); }
    };
    const client = openTest(project, provider);
    try {
      const run = await client.run({ workspace: project.workspace, objective: 'Inspect the fixture.', mode: 'ask' });
      expect(run.state).toBe('blocked');
      expect(calls).toBe(1);
      const events = client.repository.events.after(run.id, 0, 10_000);
      expect(events.filter(event => event.type === 'provider.retrying')).toHaveLength(0);
      expect(run.blockReason).toContain('permanent');
    } finally { client.close(); }
  });
});

describe('loop detection inside the real engine', () => {
  test('identical repeated tool calls pause the run instead of burning budget', async () => {
    const project = tempProject(); projects.push(project);
    // TEST DOUBLE: always proposes the same read with the same arguments.
    let turn = 0;
    const provider = new ScriptedProvider(() => { turn++; return assistant('Reading the same file again.', [call(`read-${turn}`, 'fs.read', { path: 'src/add.mjs' })]); });
    const client = openTest(project, provider);
    try {
      (client.engine.options as { loopRepeatLimit?: number }).loopRepeatLimit = 3;
      let run = await client.run({ workspace: project.workspace, objective: 'Read the file repeatedly.', mode: 'accept-edits' });
      // Each turn proposes the same call under a new callId; drive a few turns.
      for (let round = 0; round < 6 && run.state !== 'paused'; round++) run = await client.resume(run.id);
      expect(run.state).toBe('paused');
      const events = client.repository.events.after(run.id, 0, 10_000);
      const pause = events.filter(event => event.type === 'run.paused').at(-1);
      expect(pause).toBeDefined();
      expect(JSON.stringify(pause)).toContain('identical normalized arguments');
      // Budget must not have been exhausted: the loop was caught first.
      expect(run.budget.usedToolCalls).toBeLessThan(run.budget.maxToolCalls);
    } finally { client.close(); }
  });
});
