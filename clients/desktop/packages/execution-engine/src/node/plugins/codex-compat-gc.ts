import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { readPluginCatalogUnobservedAsync } from './catalog-read-health';
import {
  isObservedPluginCopy,
  isPluginCopyReadElsewhere,
  overlapsPluginCopyReferences,
} from './plugin-copy-references';
import { readOtherPluginCopyReaderLeases } from './plugin-copy-reader-lease';

/** CAN-9911 I4a (Ruling 16:12 Q8): at most one GC run in this window. */
export const COMPAT_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Q2: a key's mtime and its first non-current mark must both be this old. */
export const COMPAT_GC_GRACE_MS = 24 * 60 * 60 * 1000;
/**
 * Build temps are private until publication, so readers never lease them.
 * Q4 assumes a builder outside D3 finishes within an hour. A longer build
 * needs its own lease before this grace can safely cover it.
 */
export const COMPAT_GC_TEMP_GRACE_MS = 60 * 60 * 1000;
/** Under the compat root, written only by the daemon GC (atomic rename). */
export const COMPAT_GC_MARKS_FILE = '.gc-marks.json';

export interface CodexCompatGcEntry {
  /** Relative to the compat root, forward slashes: `<mkt>/<plugin>/<name>`. */
  readonly path: string;
  /** A key dir, a `.tmp-*` build temp, or a `.gc-*` quarantined key. */
  readonly kind: 'key' | 'temp' | 'quarantine';
  readonly mtimeMs: number;
  /** `<mkt>/<plugin>|mcp-<bool>` from the key's sidecar; none if unreadable. */
  readonly variant?: string;
}

/**
 * The pure GC rule. A key goes only when it is not current (no Codex compat
 * facet points inside it and it is not the newest key of its MCP variant),
 * no live reader leases it, its mtime is past the grace, and it was already
 * marked non-current by a run at least the grace ago. Any lease that cannot
 * be judged deletes nothing. A `.tmp-*` past its grace and a `.gc-*` left by
 * a crash between rename and removal always go.
 */
export function selectCodexCompatGc(input: {
  readonly entries: readonly CodexCompatGcEntry[];
  readonly current: (entry: string) => boolean;
  readonly leased: 'uncertain' | ((entry: string) => boolean);
  readonly marks: Readonly<Record<string, number>>;
  readonly now: number;
}): { remove: string[]; marks: Record<string, number> } {
  const newest = new Map<string, CodexCompatGcEntry>();
  for (const entry of input.entries) {
    if (entry.kind !== 'key' || entry.variant === undefined) continue;
    const seen = newest.get(entry.variant);
    if (!seen || entry.mtimeMs > seen.mtimeMs) newest.set(entry.variant, entry);
  }
  const remove: string[] = [];
  const marks: Record<string, number> = {}; // first seen non-current
  for (const entry of input.entries) {
    const age = input.now - entry.mtimeMs;
    if (entry.kind !== 'key') {
      if (entry.kind === 'quarantine' || age >= COMPAT_GC_TEMP_GRACE_MS)
        remove.push(entry.path);
      continue;
    }
    if (
      input.current(entry.path) ||
      (entry.variant !== undefined && newest.get(entry.variant) === entry)
    )
      continue;
    const prior = input.marks[entry.path];
    const markedAt = Number.isFinite(prior) ? prior : input.now;
    marks[entry.path] = markedAt;
    if (
      age >= COMPAT_GC_GRACE_MS &&
      input.now - markedAt >= COMPAT_GC_GRACE_MS &&
      input.leased !== 'uncertain' &&
      !input.leased(entry.path)
    )
      remove.push(entry.path);
  }
  return { remove: input.leased === 'uncertain' ? [] : remove, marks };
}

async function childDirs(dir: string): Promise<string[]> {
  const entries = await fs
    .readdir(dir, { withFileTypes: true })
    .catch(() => []);
  // Symlinks and files are never GC entries.
  return entries.filter((entry) => entry.isDirectory()).map((e) => e.name);
}

const readJson = (file: string): Promise<unknown> =>
  fs
    .readFile(file, 'utf8')
    .then((text): unknown => JSON.parse(text))
    .catch(() => undefined);

/** Every key, temp and quarantine dir under `<mkt>/<plugin>`; `_aggregate` excluded (Q9). */
async function scan(compatRoot: string): Promise<CodexCompatGcEntry[]> {
  const entries: CodexCompatGcEntry[] = [];
  for (const mkt of await childDirs(compatRoot)) {
    if (mkt === '_aggregate') continue;
    for (const plugin of await childDirs(path.join(compatRoot, mkt))) {
      const parent = path.join(compatRoot, mkt, plugin);
      for (const name of await childDirs(parent)) {
        const stat = await fs.lstat(path.join(parent, name)).catch(() => null);
        if (!stat?.isDirectory()) continue;
        const kind = name.startsWith('.tmp-')
          ? 'temp'
          : name.startsWith('.gc-')
            ? 'quarantine'
            : 'key';
        // A pre-P0 `<plugin>/local` keeps its sidecar beside it.
        const sidecar = (await readJson(
          path.join(
            parent,
            name === 'local' ? '' : name,
            'canopy-compatibility.json',
          ),
        )) as { sourceVersion?: unknown } | undefined;
        const mcp = /:mcp-(true|false)$/.exec(
          String(sidecar?.sourceVersion),
        )?.[1];
        entries.push({
          path: `${mkt}/${plugin}/${name}`,
          kind,
          mtimeMs: stat.mtimeMs,
          ...(kind === 'key' &&
            mcp && { variant: `${mkt}/${plugin}|mcp-${mcp}` }),
        });
      }
    }
  }
  return entries;
}

/** Read-only attributes cleared first on a retry (win32), as the capability store does. */
async function makeWritable(target: string): Promise<void> {
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink()) return;
  await fs.chmod(target, stat.isDirectory() ? 0o700 : 0o600);
  if (stat.isDirectory())
    for (const name of await fs.readdir(target))
      await makeWritable(path.join(target, name));
}

/**
 * CAN-9911 I4a: one keyed GC run over `<data>/plugin-cache/codex-compatibility`,
 * for the daemon, its sole deleter, to call holding the D3 marketplace lock.
 * Skipped inside the interval, or when the catalog is not read valid as is.
 * Each removal renames the dir to `.gc-<name>-<uuid>` beside it, then removes
 * that; a rename the OS refuses (a win32 handle) keeps the key and its mark.
 */
export async function runCodexCompatGc(options: {
  readonly dataRoot: string;
  readonly now?: number;
  readonly rename?: (from: string, to: string) => Promise<void>;
}): Promise<{ ran: boolean; removed: string[] }> {
  const managedRoot = path.join(options.dataRoot, 'plugin-cache');
  const compatRoot = path.join(managedRoot, 'codex-compatibility');
  const marksFile = path.join(compatRoot, COMPAT_GC_MARKS_FILE);
  // A junction at either level escapes the directory the daemon owns.
  // Validate before reading marks, as well as before any destructive walk.
  const [data, cache, compat, resolved] = await Promise.all([
    fs.realpath(options.dataRoot).catch(() => undefined),
    fs.lstat(managedRoot).catch(() => undefined),
    fs.lstat(compatRoot).catch(() => undefined),
    fs.realpath(compatRoot).catch(() => undefined),
  ]);
  if (
    !data ||
    !cache?.isDirectory() ||
    !compat?.isDirectory() ||
    !resolved ||
    path.relative(data, resolved) !==
      path.join('plugin-cache', 'codex-compatibility')
  )
    return { ran: false, removed: [] };
  const now = options.now ?? Date.now();
  const previous = Object(await readJson(marksFile)) as {
    lastRunAt?: unknown;
    marks?: unknown;
  };
  const since = now - Number(previous.lastRunAt);
  const catalog = await readPluginCatalogUnobservedAsync(
    path.join(options.dataRoot, 'plugins-cache.json'),
  );
  if (
    (since >= 0 && since < COMPAT_GC_INTERVAL_MS) ||
    catalog.state !== 'valid' ||
    catalog.recovered !== undefined
  )
    return { ran: false, removed: [] };
  const facets = catalog.data.marketplaces.flatMap((mkt) =>
    mkt.plugins.flatMap((plugin) => {
      const facet = plugin.facets.codexCompatibility;
      return facet ? [facet.installLocation, facet.cachePath ?? ''] : [];
    }),
  );
  const entries = await scan(compatRoot);
  const full = (entry: string): string => path.join(compatRoot, entry);
  const leasedNow = async (entry: string): Promise<boolean> =>
    (await isPluginCopyReadElsewhere(full(entry), managedRoot)) ||
    isObservedPluginCopy(full(entry));
  const uncertain =
    (await readOtherPluginCopyReaderLeases(managedRoot)).state === 'uncertain';
  const leased = new Set<string>();
  if (!uncertain)
    for (const entry of entries)
      if (entry.kind === 'key' && (await leasedNow(entry.path)))
        leased.add(entry.path);
  const selection = selectCodexCompatGc({
    entries,
    current: (entry) => overlapsPluginCopyReferences(full(entry), facets),
    leased: uncertain ? 'uncertain' : (entry): boolean => leased.has(entry),
    marks: Object(previous.marks) as Record<string, number>,
    now,
  });
  const marks = { ...selection.marks };
  const removed: string[] = [];
  const rename = options.rename ?? fs.rename;
  for (const entry of selection.remove) {
    // Lease publication and rename are not atomic. A reader arriving after
    // this last check can still lose the key and rebuild on a cache miss.
    if (marks[entry] !== undefined && (await leasedNow(entry))) continue;
    let doomed = full(entry);
    if (!path.basename(entry).startsWith('.gc-')) {
      doomed = path.join(
        path.dirname(doomed),
        `.gc-${path.basename(entry)}-${randomUUID()}`,
      );
      try {
        await rename(full(entry), doomed);
      } catch {
        continue; // EPERM/EBUSY/EACCES on win32: kept, mark kept.
      }
    }
    delete marks[entry];
    removed.push(entry);
    await fs
      .rm(doomed, { recursive: true, force: true, maxRetries: 3 })
      .catch(async () => {
        await makeWritable(doomed);
        await fs.rm(doomed, { recursive: true, force: true, maxRetries: 3 });
      })
      .catch(() => undefined); // A `.gc-*` left here goes next run.
  }
  const temp = `${marksFile}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify({ lastRunAt: now, marks }));
  await fs.rename(temp, marksFile);
  return { ran: true, removed };
}
