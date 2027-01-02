import type { BigIntStats } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { isMissingFileError } from './fs-utils';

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
  onStat?: () => void;
  onRead?: () => void;
  joinInFlight?: boolean;
}

function identityOf(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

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
        return { state: 'present', value: structuredClone(cached.value) };
      }
      if (!options.joinInFlight) return readAndParse(path, identity, started);
      const running = inFlight.get(path);
      if (running?.identity === identity) return copyOf(await running.read);
      const read = readAndParse(path, identity, started);
      const slot = { identity, read };
      inFlight.set(path, slot);
      const release = (): void => {
        if (inFlight.get(path) === slot) inFlight.delete(path);
      };
      read.then(release, release);
      return copyOf(await read);
    },
    clear() {
      generation += 1;
      entries.clear();
      inFlight.clear();
    },
  };
}
