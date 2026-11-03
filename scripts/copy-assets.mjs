import { cp, chmod, readdir } from 'node:fs/promises';
const target = new URL('../packages/storage/dist/migrations/', import.meta.url);
await cp(new URL('../packages/storage/migrations/', import.meta.url), target, { recursive: true });
await chmod(target, 0o700);
for (const name of await readdir(target)) if (name.endsWith('.sql')) await chmod(new URL(name, target), 0o600);
