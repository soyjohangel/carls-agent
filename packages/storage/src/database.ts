import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolve the migrations directory deterministically.
 *
 * `../migrations/` alone is a trap: from `src/database.ts` AND from
 * `dist/database.js` it resolves to the same SOURCE directory, so the copy the
 * build places in `dist/migrations` was never read. That works inside the
 * monorepo and breaks the moment only `dist` is shipped (package.json declares
 * `files: ["dist"]`), because the source directory is not in the package.
 *
 * Order matters: prefer the directory shipped NEXT TO the running module, and
 * fall back to the source tree only when running unbuilt (tests import src).
 * A missing or empty directory is an error, never a silently empty schema.
 */
export function migrationsDirectory(): string {
  const shipped = fileURLToPath(new URL('./migrations/', import.meta.url));
  const source = fileURLToPath(new URL('../migrations/', import.meta.url));
  for (const candidate of [shipped, source]) {
    if (existsSync(candidate) && readdirSync(candidate).some(name => /^\d+_.*\.sql$/.test(name))) return candidate;
  }
  throw new Error(`No migrations directory found. Looked in ${shipped} and ${source}. Run \`pnpm build\` so the SQL assets are copied next to the compiled module.`);
}

export interface DatabaseOptions {
  /** Milliseconds SQLite waits on a locked database before raising SQLITE_BUSY. */
  busyTimeoutMs?: number;
  /** Read-only connections never migrate and never write. */
  readOnly?: boolean;
  /** Pages of WAL beyond which SQLite attempts a passive checkpoint. */
  walAutoCheckpointPages?: number;
}

export interface WalStats { walBytes: number; databaseBytes: number; pages: number; moved: number; }

// WAL + synchronous=FULL: a committed transaction survives process death and
// power loss on a local filesystem. NORMAL would risk losing the last commits
// on power loss, which is unacceptable for an effect journal. See ADR 0003.
export class Database {
  readonly db: DatabaseSync;
  readonly directory: string;
  readonly readOnly: boolean;
  private depth = 0;
  private commitHooks: (() => void)[] = [];
  private writesSinceCheckpoint = 0;
  private readonly checkpointEveryWrites: number;
  constructor(directory: string, options: DatabaseOptions = {}) {
    this.directory = directory;
    this.readOnly = options.readOnly ?? false;
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 60_000) throw new Error('busyTimeoutMs must be an integer in [0, 60000]');
    this.checkpointEveryWrites = 512;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!this.readOnly) chmodSync(directory, 0o700);
    const file = join(directory, 'carls.sqlite');
    this.db = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: busyTimeoutMs, readOnly: this.readOnly });
    if (!this.readOnly) chmodSync(file, 0o600);
    // foreign_keys and busy_timeout are PER CONNECTION and must be set every open.
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${busyTimeoutMs};`);
    if (!this.readOnly) {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.db.exec(`PRAGMA wal_autocheckpoint=${options.walAutoCheckpointPages ?? 256};`);
      this.migrate();
    }
    const mode = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string } | undefined;
    if (mode?.journal_mode.toLowerCase() !== 'wal') throw new Error(`Expected WAL journal mode, found ${mode?.journal_mode ?? 'unknown'}. Refusing to run on a non-WAL database (network filesystems are unsupported).`);
  }
  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL, checksum TEXT)');
    const columns = this.db.prepare('PRAGMA table_info(migrations)').all() as { name: string }[];
    if (!columns.some(column => column.name === 'checksum')) this.db.exec('ALTER TABLE migrations ADD COLUMN checksum TEXT');
    const dir = migrationsDirectory();
    for (const file of readdirSync(dir).filter(f => /^\d+_.*\.sql$/.test(f)).sort()) {
      const sql = readFileSync(join(dir, file), 'utf8');
      const applied = this.db.prepare('SELECT version FROM migrations WHERE version=?').get(file);
      if (applied) continue;
      this.transaction(() => {
        this.db.exec(sql);
        this.db.prepare('INSERT INTO migrations(version,applied_at,checksum) VALUES (?,?,?)').run(file, new Date().toISOString(), checksum(sql));
      });
    }
  }
  afterCommit(hook: () => void): void { if (this.depth === 0) hook(); else this.commitHooks.push(hook); }
  transaction<T>(work: () => T): T {
    if (this.readOnly) throw new Error('Read-only connection cannot open a write transaction');
    if (this.depth > 0) return work();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const result = work();
      this.db.exec('COMMIT');
      const hooks = this.commitHooks; this.commitHooks = [];
      this.writesSinceCheckpoint++;
      for (const hook of hooks) hook();
      return result;
    }
    catch (error) { this.commitHooks = []; this.db.exec('ROLLBACK'); throw error; }
    finally { this.depth--; }
  }
  /**
   * Explicit WAL checkpoint policy: passive truncation every N committed write
   * transactions, plus an explicit call at idle/shutdown. PASSIVE never blocks
   * readers or the writer; TRUNCATE is used only when no transaction is open.
   */
  checkpointWal(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): WalStats {
    if (this.readOnly) throw new Error('Read-only connection cannot checkpoint');
    if (this.depth > 0) throw new Error('Cannot checkpoint inside a transaction');
    const row = this.db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as { busy: number; log: number; checkpointed: number } | undefined;
    this.writesSinceCheckpoint = 0;
    return { walBytes: this.sizeOf(join(this.directory, 'carls.sqlite-wal')), databaseBytes: this.sizeOf(join(this.directory, 'carls.sqlite')), pages: row?.log ?? 0, moved: row?.checkpointed ?? 0 };
  }
  maybeCheckpoint(): WalStats | null {
    if (this.readOnly || this.depth > 0 || this.writesSinceCheckpoint < this.checkpointEveryWrites) return null;
    return this.checkpointWal('PASSIVE');
  }
  private sizeOf(path: string): number { try { return statSync(path).size; } catch { return 0; } }
  close(): void {
    if (!this.db.isOpen) return;
    if (!this.readOnly && this.depth === 0) { try { this.checkpointWal('TRUNCATE'); } catch { /* best effort on shutdown */ } }
    this.db.close();
  }
}

function checksum(sql: string): string {
  // Cheap stable digest for migration tamper detection (not a security hash).
  let hash = 0x811c9dc5;
  for (let index = 0; index < sql.length; index++) { hash ^= sql.charCodeAt(index); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash.toString(16).padStart(8, '0');
}
