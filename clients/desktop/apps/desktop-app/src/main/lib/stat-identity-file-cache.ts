import type { BigIntStats } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { isMissingFileError } from './fs-utils';

/**
 * CAN-6933: parsed files keyed by the identity of the file they came from.
 * Every request stats the file. Any change of device, inode, size,
 * modification or change time re-reads it, and a stat error drops the entry
 * and is never answered from the cache. A missing file is re-stated on every
 * request. A read or parse failure caches nothing, so the next call reads
 * again.
 *
 * Limit: a same-size rewrite that leaves the inode and both timestamps
 * unchanged is served stale.
 */
const ENTRY_LIMIT = 512;

export type CachedRead<T> =
  | { readonly state: 'absent' }
  | { readonly state: 'present'; readonly value: T };

export interface StatIdentityFileCache<T> {
  read(path: string): Promise<CachedRead<T>>;
  clear(): void;
}

export interface StatIdentityFileCacheOptions<T> {
  parse: (raw: string, path: string) => T;
  /** Called before every stat; lets a caller count metadata reads. */
  onStat?: () => void;
  /** Called before every file read (a miss). */
  onRead?: () => void;
  /**
   * Concurrent misses for the same path and identity share one read and
   * parse. Off by default. Every caller then receives its own
   * `structuredClone`, so `T` must be structured-cloneable. A joined read
   * that rejects reaches every joiner and leaves nothing in flight.
   */
  joinInFlight?: boolean;
}

function identityOf(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

/** One cache per instance: entries, the entry limit and in-flight reads. */
export function createStatIdentityFileCache<T>(
  options: StatIdentityFileCacheOptions<T>,
): StatIdentityFileCache<T> {
  const entries = new Map<
    string,
    { readonly identity: string; readonly value: T }
  >();
  const inFlight = new Map<
    string,
    { readonly identity: string; readonly read: Promise<CachedRead<T>> }
  >();
  // Bumped by `clear()`, so a read that started before it stores nothing.
  let generation = 0;

  const remember = (
    path: string,
    entry: { readonly identity: string; readonly value: T },
  ): void => {
    entries.set(path, entry);
    while (entries.size > ENTRY_LIMIT) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  };

  const readAndParse = async (
    path: string,
    identity: string,
    started: number,
  ): Promise<CachedRead<T>> => {
    options.onRead?.();
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if (isMissingFileError(error)) return { state: 'absent' };
      throw error;
    }
    const value = options.parse(raw, path);
    // A file replaced while it was read keeps no entry.
    const after = await stat(path, { bigint: true }).catch(() => null);
    if (after && identityOf(after) === identity && generation === started)
      remember(path, { identity, value: structuredClone(value) });
    return { state: 'present', value };
  };

  const copyOf = (read: CachedRead<T>): CachedRead<T> =>
    read.state === 'present'
      ? { state: 'present', value: structuredClone(read.value) }
      : read;

  return {
    async read(path) {
      const started = generation;
      options.onStat?.();
      let before: BigIntStats;
      try {
        before = await stat(path, { bigint: true });
      } catch (error) {
        entries.delete(path);
        if (isMissingFileError(error)) return { state: 'absent' };
        throw error;
      }
      const identity = identityOf(before);
      const cached = entries.get(path);
      entries.delete(path);
      if (cached?.identity === identity) {
        remember(path, cached);
        // Callers own what they receive; the cached parse stays untouched.
        return { state: 'present', value: structuredClone(cached.value) };
      }
      if (!options.joinInFlight) return readAndParse(path, identity, started);
      const running = inFlight.get(path);
      if (running?.identity === identity) return copyOf(await running.read);
      // A different identity starts its own read; the newest one is joinable.
      const read = readAndParse(path, identity, started);
      const slot = { identity, read };
      inFlight.set(path, slot);
      const release = (): void => {
        if (inFlight.get(path) === slot) inFlight.delete(path);
      };
      read.then(release, release);
      // Joiners resume after this caller may already hold the value, so
      // nobody receives the shared parse itself.
      return copyOf(await read);
    },
    clear() {
      generation += 1;
      entries.clear();
      inFlight.clear();
    },
  };
}
