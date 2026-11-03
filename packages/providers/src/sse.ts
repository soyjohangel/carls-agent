import { StringDecoder } from 'node:string_decoder';
export interface SseFrame { event: string; data: string; id: string | null }
export class SseParser {
  private decoder = new StringDecoder('utf8');
  private buffer = '';
  private data: string[] = [];
  private event = 'message';
  private id: string | null = null;
  private bytes = 0;
  private eventBytes = 0;
  private done = false;
  constructor(private maxEventBytes = 262_144, private maxTotalBytes = 4_194_304) {}
  push(chunk: Uint8Array): SseFrame[] {
    if (this.done) throw new Error('SSE input after end');
    this.bytes += chunk.byteLength;
    if (this.bytes > this.maxTotalBytes) throw new Error('SSE total size limit exceeded');
    this.buffer += this.decoder.write(Buffer.from(chunk));
    const frames: SseFrame[] = [];
    let match: RegExpExecArray | null;
    while ((match = /\r\n|\n|\r/.exec(this.buffer)) !== null) {
      // A trailing CR may be half of CRLF split across network chunks.
      if (match[0] === '\r' && match.index === this.buffer.length - 1) break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const frame = this.line(line);
      if (frame) frames.push(frame);
    }
    if (Buffer.byteLength(this.buffer) > this.maxEventBytes) throw new Error('SSE line size limit exceeded');
    return frames;
  }
  private line(line: string): SseFrame | null {
    this.eventBytes += Buffer.byteLength(line) + 1;
    if (this.eventBytes > this.maxEventBytes) throw new Error('SSE event size limit exceeded');
    if (line === '') {
      const frame = this.data.length ? { event: this.event, data: this.data.join('\n'), id: this.id } : null;
      this.data = []; this.event = 'message'; this.eventBytes = 0;
      return frame;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
    else if (field === 'event') this.event = value || 'message';
    else if (field === 'id' && !value.includes('\0')) this.id = value;
    return null;
  }
  end(): SseFrame[] {
    if (this.done) return [];
    this.buffer += this.decoder.end();
    const frames: SseFrame[] = [];
    if (this.buffer) { const frame = this.line(this.buffer); if (frame) frames.push(frame); this.buffer = ''; }
    const last = this.line(''); if (last) frames.push(last);
    this.done = true;
    return frames;
  }
}
