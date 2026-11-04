import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

// Discovery record for local clients. Contains the bearer token, so it is
// written 0600 inside the 0700 state directory and never logged.
export const endpointSchema = z.object({
  schemaVersion: z.literal(1),
  apiVersion: z.literal(1),
  pid: z.number().int().positive(),
  bootId: z.string().nullable(),
  startedAt: z.string(),
  workspace: z.string(),
  stateDir: z.string(),
  // Only TCP loopback is implemented. Advertising 'unix-socket' here would be an
  // inaccurate contract: a client could accept an endpoint the daemon never writes.
  transport: z.literal('tcp-loopback'),
  url: z.string(),
  socketPath: z.string().nullable(),
  token: z.string().min(32)
}).strict();
export type Endpoint = z.infer<typeof endpointSchema>;

export const endpointPath = (stateDir: string): string => join(stateDir, 'daemon.json');

export function writeEndpoint(stateDir: string, endpoint: Endpoint): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = endpointPath(stateDir);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(endpoint, null, 2) + '\n', { mode: 0o600, flag: 'w' });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

export function readEndpoint(stateDir: string): Endpoint | null {
  try { return endpointSchema.parse(JSON.parse(readFileSync(endpointPath(stateDir), 'utf8'))); }
  catch { return null; }
}

export function removeEndpoint(stateDir: string, token: string): void {
  const current = readEndpoint(stateDir);
  if (current?.token === token) { try { unlinkSync(endpointPath(stateDir)); } catch { /* best effort */ } }
}

export function newToken(): string { return randomBytes(32).toString('base64url'); }
