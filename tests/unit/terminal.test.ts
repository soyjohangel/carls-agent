/* eslint-disable no-control-regex */
import { expect, test } from 'vitest';
import { sanitizeTerminal, TerminalDisplay } from '@carls/tools';
test('removes ANSI, OSC, control strings and C0/C1 controls', () => {
  const hostile = '\u001b[31mred\u001b[0m\u001b]0;title\u0007\u001bPpayload\u001b\\\u0000\u0007\u009b';
  const clean = sanitizeTerminal(hostile);
  expect(clean).toContain('red');
  expect(clean).not.toMatch(/[\u0000-\u001f\u009b]/);
  expect(clean).not.toContain('title');
});
test('split escape sequences never reach the display', () => {
  const display = new TerminalDisplay();
  const parts = ['ok\u001b', ']0;tit', 'le\u0007done', '\u001b[3', '1mX\u001b[0m'];
  const out = parts.map(p => display.feed(p)).join('') + display.flush();
  expect(out.replace(/\[OSC removed\]/g, '')).toBe('okdoneX');
  expect(out).not.toMatch(/[\u0000-\u001f\u009b]/);
});
