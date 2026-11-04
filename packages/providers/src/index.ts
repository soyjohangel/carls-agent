import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { isIP as isNetIP } from 'node:net';
import { z } from 'zod';
import { jsonSchemaForTools, type Message, type ProviderProfile, type ToolCall, type Usage } from '@carls/contracts';
import { SseParser } from './sse.js';
export * from './sse.js';
export class ProviderHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterMs: number | null) {
    super(`Provider HTTP ${status}${status === 429 ? ' (rate limited)' : ''}; response body withheld to protect privacy`);
  }
}
export interface ProviderTurn { message: Extract<Message, { role: 'assistant' }>; usage: Usage; finishReason: string; model: string }
export interface ModelProvider { readonly id: string; stream(messages: Message[], system: string, signal: AbortSignal, delta: (text: string) => void): Promise<ProviderTurn>; listModels(signal: AbortSignal): Promise<string[]> }
export interface HttpResponse { status: number; headers: Record<string, string>; body: AsyncIterable<Uint8Array> }
export type HttpTransport = (url: URL, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<HttpResponse>;
const privateV4 = (ip: string): boolean => {
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0) || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19 || b === 51) || a === 203 && b === 0;
};
export function publicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !privateV4(ip);
  if (family !== 6) return false;
  const normalized = ip.toLowerCase();
  if (normalized.includes('.')) return false;
  return /^[23]/.test(normalized) && !normalized.startsWith('2001:db8') && !normalized.startsWith('2001:0db8') && !normalized.startsWith('2002:') && !normalized.startsWith('2001:0000:') && !normalized.startsWith('2001:0:');
}
export function validateEndpoint(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (url.port && url.port !== '443')) throw new Error('Provider endpoint must use HTTPS/443 without credentials, query or fragment');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isNetIP(host) && !publicAddress(host)) throw new Error('Private, loopback, link-local and metadata endpoints are denied');
  if (!isNetIP(host) && (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal')) throw new Error('Internal provider endpoint denied');
  return url;
}
export const secureTransport: HttpTransport = async (url, init) => {
  validateEndpoint(url.href);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const records = isNetIP(hostname) ? [{ address: hostname, family: isNetIP(hostname) }] : await lookup(hostname, { all: true, verbatim: true });
  if (!records.length || records.some(record => !publicAddress(record.address))) throw new Error('Provider DNS resolved to a non-public address');
  const address = records[0]!;
  return new Promise<HttpResponse>((resolve, reject) => {
    const request = httpsRequest({ protocol: 'https:', hostname: address.address, family: address.family, port: 443, servername: hostname, path: url.pathname, method: init.method, headers: { ...init.headers, Host: url.host }, signal: init.signal }, response => {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers)) if (typeof value === 'string') headers[key] = value;
      resolve({ status: response.statusCode ?? 500, headers, body: response });
    });
    request.on('error', reject);
    if (init.body) request.write(init.body);
    request.end();
  });
};
const toolDeltaSchema = z.object({ index: z.number().int().nonnegative().max(7), id: z.string().max(200).optional(), function: z.object({ name: z.string().max(100).optional(), arguments: z.string().max(262_144).optional() }).strict().optional() }).passthrough();
const chunkSchema = z.object({
  model: z.string().optional(), error: z.object({ message: z.string().max(2000).optional() }).passthrough().optional(),
  choices: z.array(z.object({ index: z.number().int().nonnegative(), delta: z.object({ content: z.string().nullable().optional(), tool_calls: z.array(toolDeltaSchema).optional() }).passthrough(), finish_reason: z.string().nullable().optional() }).passthrough()).optional(),
  usage: z.object({ prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().nonnegative(), prompt_tokens_details: z.object({ cached_tokens: z.number().int().nonnegative().optional() }).passthrough().optional() }).passthrough().nullable().optional()
}).passthrough();
interface PartialCall { id: string; name: string; arguments: string }
async function cancelBody(body: AsyncIterable<Uint8Array>): Promise<void> {
  const iterator = body[Symbol.asyncIterator]();
  if (iterator.return) await iterator.return().catch(() => undefined);
}
export class OpenAIChatProvider implements ModelProvider {
  readonly id = 'openai-chat-completions';
  constructor(readonly profile: ProviderProfile, private apiKey: string, private transport: HttpTransport = secureTransport, private timeoutMs = 60_000) {
    if (!apiKey) throw new Error(`Missing provider credential in ${profile.apiKeyEnv}`);
    validateEndpoint(profile.baseUrl);
  }
  private async response(path: string, method: 'GET' | 'POST', payload: unknown, signal: AbortSignal): Promise<HttpResponse> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    const url = new URL(this.profile.baseUrl.replace(/\/$/, '') + path);
    const response = await this.transport(url, { method, headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json', Accept: method === 'GET' ? 'application/json' : 'text/event-stream' }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: combined });
    if (response.status < 200 || response.status >= 300) {
      await cancelBody(response.body);
      const header: unknown = response.headers['retry-after'];
      const retryAfter = typeof header === 'string' ? header : Array.isArray(header) && typeof header[0] === 'string' ? header[0] : undefined;
      throw new ProviderHttpError(response.status, parseRetryAfterHeader(retryAfter));
    }
    return response;
  }
  async stream(messages: Message[], system: string, signal: AbortSignal, delta: (text: string) => void): Promise<ProviderTurn> {
    const tools = Object.entries(jsonSchemaForTools()).map(([name, parameters]) => ({ type: 'function', function: { name: name.replace(/\./g, '_'), description: toolDescriptions[name], parameters, strict: false } }));
    const wireMessages: unknown[] = [{ role: 'system', content: system }, ...messages.map(message => {
      if (message.role === 'user') return { role: 'user', content: message.content };
      if (message.role === 'tool') return { role: 'tool', tool_call_id: message.callId, content: message.content };
      return { role: 'assistant', content: message.content || null, ...(message.toolCalls.length ? { tool_calls: message.toolCalls.map(call => ({ id: call.callId, type: 'function', function: { name: call.name.replace(/\./g, '_'), arguments: JSON.stringify(call.arguments) } })) } : {}) };
    })];
    const response = await this.response('/chat/completions', 'POST', { model: this.profile.model, messages: wireMessages, tools, tool_choice: 'auto', parallel_tool_calls: false, stream: true, stream_options: { include_usage: true }, max_completion_tokens: this.profile.maxOutputTokens }, signal);
    if (!(response.headers['content-type'] ?? '').toLowerCase().includes('text/event-stream')) {
      await cancelBody(response.body);
      throw new Error('Provider did not return text/event-stream; non-streaming fallback is not enabled');
    }
    const parser = new SseParser();
    let content = '', finishReason = '', model = this.profile.model; const streamState = { done: false };
    let usage: Usage = { inputTokens: null, outputTokens: null, cachedTokens: null };
    const partial = new Map<number, PartialCall>();
    const consume = (frames: ReturnType<SseParser['push']>): void => {
      for (const frame of frames) {
        if (frame.data === '[DONE]') { streamState.done = true; continue; }
        if (streamState.done) throw new Error('Provider emitted data after [DONE]');
        let raw: unknown;
        try { raw = JSON.parse(frame.data); } catch { throw new Error('Provider SSE data is not complete JSON'); }
        const chunk = chunkSchema.parse(raw);
        if (chunk.error) throw new Error('Provider reported an in-stream error; details withheld');
        if (chunk.model) model = chunk.model;
        if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens, cachedTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? null };
        for (const choice of chunk.choices ?? []) {
          if (choice.index !== 0) throw new Error('Multiple provider choices are not enabled');
          if (choice.delta.content) { content += choice.delta.content; if (content.length > 180_000) throw new Error('Provider text output limit exceeded'); delta(choice.delta.content); }
          for (const tool of choice.delta.tool_calls ?? []) {
            const current = partial.get(tool.index) ?? { id: '', name: '', arguments: '' };
            if (tool.id) { if (current.id && current.id !== tool.id) throw new Error('Tool call id changed mid-stream'); current.id = tool.id; }
            if (tool.function?.name) { if (current.name && current.name !== tool.function.name) throw new Error('Tool name changed mid-stream'); current.name = tool.function.name; }
            current.arguments += tool.function?.arguments ?? '';
            if (current.arguments.length > 131_072) throw new Error('Tool arguments exceed limit');
            partial.set(tool.index, current);
          }
          if (choice.finish_reason) { if (finishReason && finishReason !== choice.finish_reason) throw new Error('Conflicting finish reasons'); finishReason = choice.finish_reason; }
        }
      }
    };
    for await (const bytes of response.body) { signal.throwIfAborted(); consume(parser.push(bytes)); }
    consume(parser.end());
    if (!streamState.done || finishReason.length === 0) throw new Error('Provider stream ended before terminal metadata');
    if (finishReason !== 'stop' && finishReason !== 'tool_calls') throw new Error(`Provider stopped without executable completion: ${finishReason}`);
    const toolCalls: ToolCall[] = [...partial.entries()].sort(([a], [b]) => a - b).map(([, call]) => {
      if (call.id.length === 0 || call.name.length === 0) throw new Error('Incomplete tool call');
      let args: unknown; try { args = JSON.parse(call.arguments); } catch { throw new Error('Incomplete tool-call JSON'); }
      const argsObject = z.record(z.string(), z.unknown()).parse(args);
      const name = call.name.replace(/_/g, '.');
      if (name === 'validation.run') return { callId: call.id, name, arguments: argsObject };
      return { callId: call.id, name, arguments: { tool: name, ...argsObject } };
    });
    if (finishReason === 'tool_calls' && !toolCalls.length) throw new Error('Tool finish reason without complete tool calls');
    if (finishReason === 'stop' && toolCalls.length) throw new Error('Tool calls on a stop finish are not executed');
    return { message: { role: 'assistant', content, toolCalls }, usage, finishReason, model };
  }
  async listModels(signal: AbortSignal): Promise<string[]> {
    const response = await this.response('/models', 'GET', undefined, signal);
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.byteLength; if (size > 1_048_576) throw new Error('Model catalog response exceeds limit'); chunks.push(chunk); }
    const schema = z.object({ data: z.array(z.object({ id: z.string().min(1).max(200) }).passthrough()) }).passthrough();
    return schema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).data.map(model => model.id).sort();
  }
}
const toolDescriptions: Record<string, string> = {
  'fs.list': 'List one workspace directory. Does not follow symlinks.',
  'fs.read': 'Read a bounded UTF-8 text file and obtain its sha256 for patch preconditions.',
  'fs.search': 'Literal, case-sensitive text search in workspace; bounded results.',
  'fs.patch': 'Replace exactly one text occurrence. expectedHash must come from a current read. May require human approval.',
  'validation.run': 'Run only the operator-configured validation command in a network-disabled OS sandbox. Requires approval.'
};
export class ProviderRegistry {
  private providers = new Map<string, ModelProvider>();
  register(provider: ModelProvider): void { if (this.providers.has(provider.id)) throw new Error('Provider already registered'); this.providers.set(provider.id, provider); }
  get(id: string): ModelProvider { const provider = this.providers.get(id); if (!provider) throw new Error(`Provider not registered: ${id}`); return provider; }
  list(): string[] { return [...this.providers.keys()]; }
}
export function credentialFor(profile: ProviderProfile, env: NodeJS.ProcessEnv = process.env): string {
  const key = env[profile.apiKeyEnv] ?? (profile.apiKeyEnv === 'CARLS_API_KEY' ? env.OPENAI_API_KEY : undefined);
  if (!key) throw new Error(`No credential: set ${profile.apiKeyEnv}${profile.apiKeyEnv === 'CARLS_API_KEY' ? ' or OPENAI_API_KEY' : ''}`);
  return key;
}

/**
 * Explicitly unconfigured provider. Used when the operator has not supplied a
 * credential: control-plane operations still work, and any model call fails
 * with a clear reason instead of silently pretending to succeed.
 * This is NOT a test double and never fabricates a model response.
 */
export class UnconfiguredProvider implements ModelProvider {
  readonly id = 'openai-chat-completions';
  constructor(readonly profile: ProviderProfile, private readonly reason: string) {}
  stream(): Promise<ProviderTurn> { return Promise.reject(new Error(this.reason)); }
  listModels(): Promise<string[]> { return Promise.reject(new Error(this.reason)); }
}

function parseRetryAfterHeader(header: string | undefined): number | null {
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}
