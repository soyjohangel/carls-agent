import { expect, test } from 'vitest';
import { SseParser, OpenAIChatProvider, publicAddress, validateEndpoint, type HttpTransport } from '@carls/providers';
import { testProfile } from '../fixtures/helpers.js';
const encoder = new TextEncoder();
function streamFrom(bytes: Uint8Array[]): AsyncIterable<Uint8Array> { return { async *[Symbol.asyncIterator]() { for (const b of bytes) { await Promise.resolve(); yield b; } } }; }
function sseTransport(chunks: string[], status = 200): HttpTransport {
  return () => Promise.resolve({ status, headers: { 'content-type': 'text/event-stream' }, body: streamFrom(chunks.map(c => encoder.encode(c))) });
}
test('SSE handles fragmented UTF-8, CRLF split across chunks, comments and multiline data', () => {
  const parser = new SseParser();
  const text = ': comment\r\nevent: x\r\ndata: {"a":"é\r\ndata: 中"}\r\n\r\n';
  const bytes = encoder.encode(text);
  const frames = [];
  for (let i = 0; i < bytes.length; i += 3) frames.push(...parser.push(bytes.subarray(i, i + 3)));
  frames.push(...parser.end());
  expect(frames).toHaveLength(1);
  expect(frames[0]!.data).toBe('{"a":"é\n中"}');
});
test('SSE enforces size limits', () => {
  const parser = new SseParser(32, 64);
  expect(() => parser.push(encoder.encode('data: ' + 'x'.repeat(100)))).toThrow();
});
test('provider assembles fragmented tool arguments only after complete JSON', async () => {
  const chunks = [
    'data: {"model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"fs_read","arguments":"{\\"path\\":"}}]}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"src/a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
    'data: {"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n',
    'data: [DONE]\n\n'
  ];
  const provider = new OpenAIChatProvider(testProfile, 'test-key', sseTransport(chunks));
  const turn = await provider.stream([], 'system', new AbortController().signal, () => undefined);
  expect(turn.message.toolCalls).toEqual([{ callId: 'c1', name: 'fs.read', arguments: { tool: 'fs.read', path: 'src/a.ts' } }]);
  expect(turn.usage.inputTokens).toBe(3);
});
test('provider rejects incomplete tool JSON and in-stream errors without executing', async () => {
  const incomplete = ['data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"fs_read","arguments":"{"}}]},"finish_reason":"tool_calls"}]}\n\n', 'data: [DONE]\n\n'];
  const provider = new OpenAIChatProvider(testProfile, 'test-key', sseTransport(incomplete));
  await expect(provider.stream([], 's', new AbortController().signal, () => undefined)).rejects.toThrow('Incomplete tool-call JSON');
  const errored = new OpenAIChatProvider(testProfile, 'test-key', sseTransport(['data: {"error":{"message":"secret detail"}}\n\n']));
  await expect(errored.stream([], 's', new AbortController().signal, () => undefined)).rejects.toThrow('details withheld');
});
test('provider HTTP errors do not expose response bodies or credentials', async () => {
  const transport: HttpTransport = () => Promise.resolve({ status: 401, headers: {}, body: streamFrom([encoder.encode('secret-body')]) });
  const provider = new OpenAIChatProvider(testProfile, 'test-key', transport);
  await expect(provider.stream([], 's', new AbortController().signal, () => undefined)).rejects.toThrow('Provider HTTP 401');
});
test('endpoint validation and public-address filter reject internal targets', () => {
  expect(() => validateEndpoint('http://api.example/v1')).toThrow();
  expect(() => validateEndpoint('https://user:pass@api.example/v1')).toThrow();
  expect(() => validateEndpoint('https://api.example/v1?key=x')).toThrow();
  expect(() => validateEndpoint('https://127.0.0.1/v1')).toThrow();
  expect(() => validateEndpoint('https://localhost/v1')).toThrow();
  for (const ip of ['10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '2001:db8::1']) expect(publicAddress(ip)).toBe(false);
  expect(publicAddress('8.8.8.8')).toBe(true);
  expect(publicAddress('2606:4700::1111')).toBe(true);
});
