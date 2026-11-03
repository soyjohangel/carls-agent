import { afterEach, expect, test } from 'vitest';
import { openTest, tempProject, ScriptedProvider, assistant, type TempProject } from '../fixtures/helpers.js';
const projects: TempProject[] = [];
afterEach(() => { for (const p of projects.splice(0)) p.cleanup(); });
test('engine redacts credentials split across provider deltas and persists actual model metadata', async () => {
  const p = tempProject(); projects.push(p);
  const secret = 'test-only-secret-sentinel-123456';
  const provider = new ScriptedProvider(() => assistant('done'));
  const original = provider.stream.bind(provider);
  provider.stream = async (messages, system, signal, delta) => {
    const text = `prefix ${secret} suffix \u001b]0;title\u0007`;
    for (let i = 0; i < text.length; i += 5) delta(text.slice(i, i + 5));
    return original(messages, system, signal, () => undefined);
  };
  const client = openTest(p, provider);
  try {
    const run = await client.run({ workspace: p.workspace, objective: 'Stream safely' });
    expect(run.state).toBe('completed');
    const events = client.repository.events.after(run.id, 0, 10000);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('\\u001b');
    expect(events.some(e => e.type === 'provider.completed' && e.payload.model === 'TEST-DOUBLE-NOT-A-REAL-MODEL')).toBe(true);
    const deltas = events.filter(e => e.type === 'message.delta');
    expect(deltas.length).toBeGreaterThan(0);
  } finally { client.close(); }
});
