import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export class Database {
  readonly db: DatabaseSync;
  private depth = 0;
  private commitHooks: (() => void)[] = [];
  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.db = new DatabaseSync(join(directory, 'carls.sqlite'), { enableForeignKeyConstraints: true, timeout: 3000 });
    chmodSync(join(directory, 'carls.sqlite'), 0o600);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;');
    this.migrate();
  }
  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const dir = fileURLToPath(new URL('../migrations/', import.meta.url));
    for (const file of readdirSync(dir).filter(f => /^\d+_.*\.sql$/.test(f)).sort()) {
      if (this.db.prepare('SELECT version FROM migrations WHERE version=?').get(file)) continue;
      this.transaction(() => {
        this.db.exec(readFileSync(join(dir, file), 'utf8'));
        this.db.prepare('INSERT INTO migrations(version,applied_at) VALUES (?,?)').run(file, new Date().toISOString());
      });
    }
  }
  afterCommit(hook: () => void): void { if (this.depth === 0) hook(); else this.commitHooks.push(hook); }
  transaction<T>(work: () => T): T {
    if (this.depth > 0) return work();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    try { const result = work(); this.db.exec('COMMIT'); const hooks = this.commitHooks; this.commitHooks = []; for (const hook of hooks) hook(); return result; }
    catch (error) { this.commitHooks = []; this.db.exec('ROLLBACK'); throw error; }
    finally { this.depth--; }
  }
  close(): void { if (this.db.isOpen) this.db.close(); }
}
