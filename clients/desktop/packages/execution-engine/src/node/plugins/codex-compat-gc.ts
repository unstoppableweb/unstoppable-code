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

export const COMPAT_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const COMPAT_GC_GRACE_MS = 24 * 60 * 60 * 1000;
export const COMPAT_GC_TEMP_GRACE_MS = 60 * 60 * 1000;
export const COMPAT_GC_MARKS_FILE = '.gc-marks.json';

export interface CodexCompatGcEntry {
  readonly path: string;
  readonly kind: 'key' | 'temp' | 'quarantine';
  readonly mtimeMs: number;
  readonly variant?: string;
}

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
  const marks: Record<string, number> = {};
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
  return entries.filter((entry) => entry.isDirectory()).map((e) => e.name);
}

const readJson = (file: string): Promise<unknown> =>
  fs
    .readFile(file, 'utf8')
    .then((text): unknown => JSON.parse(text))
    .catch(() => undefined);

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

async function makeWritable(target: string): Promise<void> {
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink()) return;
  await fs.chmod(target, stat.isDirectory() ? 0o700 : 0o600);
  if (stat.isDirectory())
    for (const name of await fs.readdir(target))
      await makeWritable(path.join(target, name));
}

export async function runCodexCompatGc(options: {
  readonly dataRoot: string;
  readonly now?: number;
}): Promise<{ ran: boolean; removed: string[] }> {
  const managedRoot = path.join(options.dataRoot, 'plugin-cache');
  const compatRoot = path.join(managedRoot, 'codex-compatibility');
  const marksFile = path.join(compatRoot, COMPAT_GC_MARKS_FILE);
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
  for (const entry of selection.remove) {
    if (marks[entry] !== undefined && (await leasedNow(entry))) continue;
    let doomed = full(entry);
    if (!path.basename(entry).startsWith('.gc-')) {
      doomed = path.join(
        path.dirname(doomed),
        `.gc-${path.basename(entry)}-${randomUUID()}`,
      );
      try {
        await fs.rename(full(entry), doomed);
      } catch {
        continue;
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
      .catch(() => undefined);
  }
  const temp = `${marksFile}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify({ lastRunAt: now, marks }));
  await fs.rename(temp, marksFile);
  return { ran: true, removed };
}
