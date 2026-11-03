import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Artifact } from '@carls/contracts';
export const digest = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
export class ArtifactStore {
  constructor(readonly root: string) { mkdirSync(root, { recursive: true, mode: 0o700 }); }
  write(runId: string, kind: Artifact['kind'], content: string, mediaType = 'application/json'): { artifact: Artifact; content: string } {
    const id = randomUUID();
    const hash = digest(content);
    const relativePath = join('artifacts', runId, `${id}-${hash.slice(0, 12)}`);
    const path = join(this.root, relativePath);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.tmp`;
    try { writeFileSync(temp, content, { mode: 0o600, flag: 'wx' }); renameSync(temp, path); }
    catch (error) { try { unlinkSync(temp); } catch { /* best-effort cleanup of our own temp file */ } throw error; }
    return { artifact: { id, runId, kind, mediaType, sha256: hash, bytes: Buffer.byteLength(content), relativePath, createdAt: new Date().toISOString() }, content };
  }
  read(artifact: Artifact): string {
    const content = readFileSync(join(this.root, artifact.relativePath), 'utf8');
    if (digest(content) !== artifact.sha256) throw new Error(`Artifact integrity failure: ${artifact.id}`);
    return content;
  }
}
