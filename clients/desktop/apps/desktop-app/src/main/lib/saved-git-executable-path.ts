import { statPreferencesFile } from './preferences-store';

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
    stats = await statPreferencesFile();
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
