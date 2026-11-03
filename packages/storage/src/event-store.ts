import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { eventSchema, type CarlsEvent, type EventInput } from '@carls/contracts';
import type { Database } from './database.js';
export class EventStore {
  private bus = new EventEmitter();
  constructor(private db: Database) { this.bus.setMaxListeners(128); }
  append(runId: string, input: EventInput, actorId = 'engine', correlationId: string | null = null): CarlsEvent {
    return this.db.transaction(() => {
      const row = this.db.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS seq FROM events WHERE run_id=?').get(runId) as { seq: number };
      const event = eventSchema.parse({ schemaVersion: 1, eventId: randomUUID(), runId, sequence: row.seq, timestamp: new Date().toISOString(), actorId, correlationId, ...input });
      this.db.db.prepare('INSERT INTO events(run_id,event_id,type,data) VALUES (?,?,?,?)').run(runId, event.eventId, event.type, JSON.stringify(event));
      this.db.afterCommit(() => this.bus.emit(runId, event));
      return event;
    });
  }
  after(runId: string, sequence: number, limit = 1000): CarlsEvent[] {
    const rows = this.db.db.prepare('SELECT data FROM events WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT ?').all(runId, sequence, limit) as { data: string }[];
    return rows.map(row => eventSchema.parse(JSON.parse(row.data)));
  }
  async *stream(runId: string, after = 0, signal?: AbortSignal): AsyncGenerator<CarlsEvent> {
    const queue: CarlsEvent[] = [];
    const state = { failed: false };
    const listener = (event: CarlsEvent): void => {
      if (queue.length >= 1024) { state.failed = true; queue.length = 0; return; }
      queue.push(event);
    };
    this.bus.on(runId, listener);
    let cursor = after;
    try {
      while (!signal?.aborted) {
        const events = this.after(runId, cursor);
        for (const event of events) { cursor = event.sequence; yield event; }
        if (state.failed) throw new Error('Slow event consumer: reconnect with the last printed sequence');
        if (queue.length === 0) await new Promise<void>(resolve => {
          const wake = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', wake); this.bus.off(runId, wake); resolve(); };
          const timer = setTimeout(wake, 250);
          this.bus.once(runId, wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
        while (queue.length > 0) {
          const event = queue.shift();
          if (event && event.sequence > cursor) { cursor = event.sequence; yield event; }
        }
      }
    } finally { this.bus.off(runId, listener); }
  }
}
