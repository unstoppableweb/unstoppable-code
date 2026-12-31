import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { open, opendir, stat } from 'node:fs/promises';
import * as path from 'node:path';

const MAX_ENTRIES = 2_000;
const MAX_DEPTH = 8;
const SKIPPED_DIRS = new Set(['.git', 'node_modules']);
const CONTENT_FILES = new Set([
  'SKILL.md',
  'plugin.json',
  'marketplace.json',
  '.mcp.json',
  'hooks.json',
]);
const MAX_CONTENT_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const CACHE_TTL_MS = 5_000;

const cache = new Map<string, { at: number; digest: string | undefined }>();

export async function harnessCopyFingerprint(
  folder: string,
  options: {
    readonly fresh?: boolean;
    readonly now?: number;
  } = {},
): Promise<string | undefined> {
  const now = options.now ?? Date.now();
  const cached = cache.get(folder);
  if (
    options.fresh !== true &&
    cached !== undefined &&
    now - cached.at < CACHE_TTL_MS
  )
    return cached.digest;
  const digest = await digestFolder(folder);
  cache.set(folder, { at: now, digest });
  return digest;
}

export function forgetHarnessCopyFingerprints(): void {
  cache.clear();
}

async function digestFolder(folder: string): Promise<string | undefined> {
  try {
    if (!(await stat(folder)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const hash = createHash('sha256');
  const lines: string[] = [];
  let entries = 0;
  let bytes = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw new Error('Fingerprint depth limit');
    const children: Dirent[] = [];
    for await (const child of await opendir(dir, { bufferSize: 32 })) {
      if (++entries > MAX_ENTRIES) throw new Error('Fingerprint entry limit');
      children.push(child);
    }
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const child of children) {
      const full = path.join(dir, child.name);
      const relative = path.relative(folder, full).split(path.sep).join('/');
      if (child.isDirectory()) {
        if (SKIPPED_DIRS.has(child.name)) continue;
        lines.push(`d ${relative}`);
        await walk(full, depth + 1);
        continue;
      }
      if (!child.isFile()) {
        lines.push(`o ${relative}`);
        continue;
      }
      const size = (await stat(full)).size;
      lines.push(`f ${relative} ${size}`);
      if (!CONTENT_FILES.has(child.name) || size > MAX_CONTENT_BYTES) continue;
      bytes += size;
      if (bytes > MAX_TOTAL_BYTES) throw new Error('Fingerprint content limit');
      const file = await open(full, 'r');
      try {
        const buffer = Buffer.alloc(size);
        const { bytesRead } = await file.read(buffer, 0, size, 0);
        if (bytesRead !== size || (await file.stat()).size !== size)
          throw new Error('Fingerprint file changed');
        lines.push(
          `c ${relative} ${createHash('sha256').update(buffer).digest('hex')}`,
        );
      } finally {
        await file.close();
      }
    }
  };
  try {
    await walk(folder, 0);
  } catch {
    return undefined;
  }
  hash.update(lines.join('\n'));
  return hash.digest('hex').slice(0, 32);
}
