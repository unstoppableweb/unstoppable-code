import { open, readdir, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import { normalizeLimit } from '../concurrency';
import { isRecord } from '../type-guards';

export async function readFileHead(
  filePath: string,
  maxBytes: number,
): Promise<string> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

export async function readFileTail(
  filePath: string,
  maxBytes: number,
  sizeBytes: number,
): Promise<string> {
  const start = Math.max(0, sizeBytes - maxBytes);
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, start);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    if (start === 0) return text;
    const newline = text.indexOf('\n');
    return newline === -1 ? '' : text.slice(newline + 1);
  } finally {
    await handle.close();
  }
}

export async function lastMessageAt(
  file: FileEntryWithStats,
  head: string,
  maxBytes: number,
  pool: ReadPool,
  isMessage: (record: Record<string, unknown>) => boolean,
): Promise<string | null> {
  const tail =
    file.sizeBytes <= maxBytes
      ? head
      : await pool
          .run(() => readFileTail(file.path, maxBytes, file.sizeBytes))
          .catch(() => '');
  const records = parseJsonLinesHead(tail, maxBytes);
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record && isMessage(record)) {
      const at = isoFromValue(record.timestamp);
      if (at) return at;
    }
  }
  return null;
}

export function parseJsonLinesHead(
  head: string,
  maxBytes: number,
): Record<string, unknown>[] {
  const lines = head.split('\n');
  const truncated = Buffer.byteLength(head, 'utf8') >= maxBytes;
  if (truncated && !head.endsWith('\n')) lines.pop();
  const records: Record<string, unknown>[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) records.push(parsed);
    } catch {}
  }
  return records;
}

export interface ReadPool {
  run<T>(task: () => Promise<T>): Promise<T>;
}

export function createReadPool(limit: number): ReadPool {
  const max = normalizeLimit(limit);
  let active = 0;
  const waiting: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < max) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiting.push(resolve);
    });
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };
  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

export interface FileEntryWithStats {
  path: string;
  name: string;
  sizeBytes: number;
  mtimeMs: number;
}

export async function listFilesNewestFirst(
  directory: string,
  filter: (entry: Dirent) => boolean,
  pool: ReadPool,
): Promise<FileEntryWithStats[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const matching = entries.filter((entry) => entry.isFile() && filter(entry));
  const files = (
    await Promise.all(
      matching.map(async (entry): Promise<FileEntryWithStats | null> => {
        const filePath = join(directory, entry.name);
        try {
          const stats = await pool.run(() => stat(filePath));
          return {
            path: filePath,
            name: entry.name,
            sizeBytes: stats.size,
            mtimeMs: stats.mtimeMs,
          };
        } catch {
          return null;
        }
      }),
    )
  ).filter((file): file is FileEntryWithStats => file !== null);
  return files.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || compareText(b.name, a.name),
  );
}

export function compareText(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al !== bl) return al < bl ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isoFromMs(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

export function isoFromValue(value: unknown): string | null {
  if (typeof value === 'number') return isoFromMs(value);
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function laterIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

export function mapValues<K, V>(map: Map<K, V>): V[] {
  const out: V[] = [];
  map.forEach((value) => out.push(value));
  return out;
}
