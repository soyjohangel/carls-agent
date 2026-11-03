/* Terminal sanitizers intentionally match ASCII control bytes and C1 controls. */
/* eslint-disable no-control-regex */
export function sanitizeTerminal(value: string): string {
  return value.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '[OSC removed]').replace(/\x1b[P^_X][\s\S]*?\x1b\\/g, '[control string removed]').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b[@-_]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/g, '');
}
export class TerminalDisplay {
  private pending = '';
  feed(value: string): string {
    const combined = this.pending + value;
    const partial = /\x1b(?:\][^\x07\x1b]*(?:\x1b)?$|\[[0-?]*[ -/]*$|[P^_X][\s\S]*$)?$/.exec(combined);
    const end = partial ? partial.index : combined.length;
    this.pending = combined.slice(end);
    if (this.pending.length > 8192) { const escaped = sanitizeTerminal(this.pending); this.pending = ''; return escaped; }
    return sanitizeTerminal(combined.slice(0, end));
  }
  flush(): string { const value = sanitizeTerminal(this.pending); this.pending = ''; return value; }
}
