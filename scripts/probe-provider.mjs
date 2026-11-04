#!/usr/bin/env node
// Bounded, opt-in protocol probe for an OpenAI-compatible gateway.
//
// Safety contract (see docs/sharellm-annex.md):
//   - the key is read ONLY from the environment, never printed, never persisted;
//   - requests are sequential and capped by --max-requests;
//   - prompts are synthetic; nothing the model returns is ever executed;
//   - HTTP 200 alone is not success: the payload must satisfy the test.
//
// This probe measures protocol conformance, not model quality.
import { performance } from 'node:perf_hooks';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const baseUrl = arg('base-url', 'https://sharellm.net/v1').replace(/\/$/, '');
const keyVar = arg('key-var', 'SHARELLM_API_KEY');
const key = process.env[keyVar];
const models = arg('models', '').split(',').map((s) => s.trim()).filter(Boolean);
const maxRequests = Number(arg('max-requests', '6'));
const maxTokens = Number(arg('max-tokens', '64'));
const delayMs = Number(arg('delay-ms', '1500'));

if (!key) {
  console.log(JSON.stringify({ error: 'missing_credential', keyVar, verified: false }, null, 2));
  process.exit(2);
}
if (models.length === 0) {
  console.log(JSON.stringify({ error: 'no_models_specified', verified: false }, null, 2));
  process.exit(2);
}

let sent = 0;
let costAbort = null;
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A gateway may meter a request even when its account-level usage endpoint
// still reports zero. Observed live: usage.cost > 0 while /billing/usage said 0.
// Any non-zero cost therefore aborts the remaining budget immediately.
function detectCost(usage) {
  if (costAbort || !usage || typeof usage !== 'object') return;
  const direct = Number(usage.cost ?? 0);
  const nested = Number(usage.cost_details?.total_cost ?? 0);
  const total = (Number.isFinite(direct) ? direct : 0) + (Number.isFinite(nested) ? nested : 0);
  if (total > 0) costAbort = { observedCostUsd: total, afterRequest: sent, reason: 'non-zero cost reported; free status not confirmed' };
}

// Classification is deliberately explicit: an adapter bug must never be
// reported as a model limitation, and a 200 with an empty body is not a pass.
function classify(status, body, retryAfter) {
  if (status === 401 || status === 403) return 'auth_error';
  if (status === 402) return 'quota_or_payment';
  if (status === 404) return 'unavailable';
  if (status === 429) return retryAfter ? `rate_limited (Retry-After: ${retryAfter}s)` : 'rate_limited';
  if (status >= 500) return 'provider_unavailable';
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  if (/insufficient|quota|balance|billing|credit/i.test(text) && status >= 400) return 'quota_or_payment';
  if (/not support|unsupported|invalid_request_error/i.test(text) && status >= 400) return 'unsupported';
  return status >= 400 ? `http_${status}` : 'ok';
}

async function call(model, payload, stream) {
  if (costAbort) return { skipped: `aborted: ${costAbort.reason}` };
  if (sent >= maxRequests) return { skipped: 'request_budget_exhausted' };
  sent += 1;
  const started = performance.now();
  let response;
  try {
    response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, max_tokens: maxTokens, ...payload }),
      signal: globalThis.AbortSignal.timeout(90_000),
    });
  } catch (error) {
    return { verdict: 'transport_error', detail: String(error?.name ?? error), latencyMs: Math.round(performance.now() - started) };
  }
  const retryAfter = response.headers.get('retry-after');
  const latencyMs = Math.round(performance.now() - started);

  if (!response.ok) {
    const raw = await response.text().catch(() => '');
    return {
      verdict: classify(response.status, raw, retryAfter),
      httpStatus: response.status,
      latencyMs,
      // Redact anything that looks like a key before it can reach evidence.
      detail: raw.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]').slice(0, 300),
    };
  }

  if (!stream) {
    let json;
    try { json = await response.json(); } catch { return { verdict: 'adapter_failure', detail: 'body is not JSON', httpStatus: 200, latencyMs }; }
    detectCost(json?.usage);
    return { verdict: 'ok', httpStatus: 200, latencyMs, json };
  }

  const reader = response.body.getReader();
  const decoder = new globalThis.TextDecoder();
  let buffer = '';
  let chunks = 0;
  let content = '';
  let finish = null;
  let sawDone = false;
  let usage = null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const data = t.slice(5).trim();
      if (data === '[DONE]') { sawDone = true; continue; }
      try {
        const parsed = JSON.parse(data);
        chunks += 1;
        const choice = parsed.choices?.[0];
        if (choice?.delta?.content) content += choice.delta.content;
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (parsed.usage) usage = parsed.usage;
      } catch { /* keep-alive or comment line */ }
    }
  }
  detectCost(usage);
  return { verdict: 'ok', httpStatus: 200, latencyMs, stream: { chunks, contentChars: content.length, finishReason: finish, sawDone, usage } };
}

const ADD_TOOL = {
  type: 'function',
  function: {
    name: 'add',
    description: 'Add two integers. Synthetic test tool; it has no side effects.',
    parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false },
  },
};

for (const model of models) {
  const row = { model, tests: {} };

  // 1. plain text
  const text = await call(model, { messages: [{ role: 'user', content: 'Reply with exactly the word: PROBE_OK' }] }, false);
  if (text.skipped) row.tests.text = { verdict: text.skipped };
  else if (text.verdict !== 'ok') row.tests.text = text;
  else {
    const message = text.json?.choices?.[0]?.message;
    const body = typeof message?.content === 'string' ? message.content : '';
    row.tests.text = {
      verdict: body.trim().length > 0 ? 'pass' : 'fail_empty_content',
      httpStatus: text.httpStatus,
      latencyMs: text.latencyMs,
      finishReason: text.json?.choices?.[0]?.finish_reason ?? null,
      returnedModel: text.json?.model ?? null,
      usage: text.json?.usage ?? null,
      contentPreview: body.slice(0, 80),
    };
  }
  await sleep(delayMs);

  // 2. incremental streaming with a correct finish
  const stream = await call(model, { messages: [{ role: 'user', content: 'Count from 1 to 5, separated by spaces.' }], stream: true }, true);
  if (stream.skipped) row.tests.streaming = { verdict: stream.skipped };
  else if (stream.verdict !== 'ok') row.tests.streaming = stream;
  else {
    const s = stream.stream;
    const incremental = s.chunks > 1;
    const finished = s.finishReason !== null;
    row.tests.streaming = {
      verdict: incremental && finished && s.contentChars > 0 ? 'pass' : `fail (incremental=${incremental}, finish=${s.finishReason}, done=${s.sawDone})`,
      latencyMs: stream.latencyMs,
      ...s,
    };
  }
  await sleep(delayMs);

  // 3. tool calling with an innocuous function; the proposal is never executed
  const tools = await call(model, {
    messages: [{ role: 'user', content: 'Use the add tool to compute 2 + 3. Do not answer in prose.' }],
    tools: [ADD_TOOL],
    tool_choice: 'auto',
  }, false);
  if (tools.skipped) row.tests.toolCalling = { verdict: tools.skipped };
  else if (tools.verdict !== 'ok') row.tests.toolCalling = tools;
  else {
    const message = tools.json?.choices?.[0]?.message;
    const calls = message?.tool_calls ?? [];
    const first = calls[0]?.function;
    let args = null;
    let argsValid = false;
    try { args = JSON.parse(first?.arguments ?? 'null'); argsValid = args !== null && typeof args.a === 'number' && typeof args.b === 'number'; } catch { argsValid = false; }
    row.tests.toolCalling = {
      verdict: first?.name === 'add' && argsValid ? 'pass' : calls.length === 0 ? 'fail_no_tool_call' : 'fail_malformed_tool_call',
      latencyMs: tools.latencyMs,
      toolName: first?.name ?? null,
      arguments: args,
      finishReason: tools.json?.choices?.[0]?.finish_reason ?? null,
      executed: false,
    };
  }

  results.push(row);
  await sleep(delayMs);
}

console.log(JSON.stringify({
  baseUrl,
  credentialSource: `env:${keyVar}`,
  requestsSent: sent,
  costAbort,
  requestBudget: maxRequests,
  maxTokensPerRequest: maxTokens,
  structuredOutput: 'not tested (not advertised in /v1/models; would exceed the authorized request budget)',
  note: 'Protocol conformance only. Not a measure of model quality. No model output was executed.',
  results,
}, null, 2));
