import { stat } from 'node:fs/promises';
import { getPreferencesFilePath } from './paths';

/*
 * The saved Git path that spawn-time resolution checks on every Linux Git
 * launch (CAN-6897). It is read through the preferences store's public read
 * and kept while preferences.json, the preferences document's own file, keeps
 * the same device, inode, size, modification and change times. Every writer
 * replaces the file atomically, so a write changes that identity. A file
 * changed within the settle window, a timestamp in the future, or a file that
 * cannot be stat'ed is read again on every launch, as before.
 */

/** Timestamps closer to now than this may not yet reflect a write. */
const SETTLE_WINDOW_MS = 3_000;

let remembered:
  | { readonly identity: string; readonly path: string | null }
  | undefined;

function bigintField(value: object, key: string): bigint | undefined {
  const field: unknown = Reflect.get(value, key);
  return typeof field === 'bigint' ? field : undefined;
}

async function preferencesFileIdentity(now: number): Promise<string | null> {
  let stats: unknown;
  try {
    stats = await stat(getPreferencesFilePath(), { bigint: true });
  } catch {
    return null;
  }
  if (typeof stats !== 'object' || stats === null) return null;
  const dev = bigintField(stats, 'dev');
  const ino = bigintField(stats, 'ino');
  const size = bigintField(stats, 'size');
  const mtimeNs = bigintField(stats, 'mtimeNs');
  const ctimeNs = bigintField(stats, 'ctimeNs');
  if (
    dev === undefined ||
    ino === undefined ||
    size === undefined ||
    mtimeNs === undefined ||
    ctimeNs === undefined
  )
    return null;
  const changedAtMs = Number(
    (mtimeNs > ctimeNs ? mtimeNs : ctimeNs) / 1_000_000n,
  );
  if (changedAtMs > now || now - changedAtMs < SETTLE_WINDOW_MS) return null;
  return [dev, ino, size, mtimeNs, ctimeNs].join(':');
}

/**
 * The saved Git path, read with `load` unless preferences.json is unchanged
 * and settled. `clock` is the time the settle window is measured against.
 */
export async function readSavedGitExecutablePath(
  load: () => Promise<string | null>,
  clock: () => number = Date.now,
): Promise<string | null> {
  const identity = await preferencesFileIdentity(clock());
  if (identity !== null && remembered?.identity === identity)
    return remembered.path;
  const path = await load();
  remembered = identity === null ? undefined : { identity, path };
  return path;
}
