import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import {
  worktreeIdForStorageKey,
  worktreeStorageKeyOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { DaemonCostIndexHost } from './host';

/*
 * CAN-9905: the cost index root's upkeep, all in the daemon:
 * - the legacy import copies cost written before this move (per-entry
 *   `<chat root>/cost/<storageKey>` and `<container>/cost`) into the root,
 *   once. It only reads those folders; Electron main's purge and deletion
 *   remove them with the folders they already delete.
 * - the collector drops a retained copy whose container is gone or was
 *   archived again, and a live entry's files once the entry is gone, after a
 *   grace window (Ruling 15:13 c: one hour) that covers an archive capture
 *   still before its manifest commit.
 * - the retained read gives the archive list its sealed total and the
 *   disk-usage line its bytes.
 */

export const COST_GC_GRACE_MS = 60 * 60 * 1000;

interface LegacyImportMarker {
  readonly version: 1;
  readonly completedAt: string;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function directoryNames(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && isValidId(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** A copy that never writes the source and never replaces what is there. */
async function copyIfAbsent(source: string, target: string): Promise<boolean> {
  if (!(await exists(source)) || (await exists(target))) return false;
  const staging = `${target}.import-${String(process.pid)}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(join(staging, '..'), { recursive: true });
  await cp(source, staging, {
    recursive: true,
    force: false,
    errorOnExist: false,
    // Symlinks are copied as links and never followed out of the source.
    verbatimSymlinks: true,
  });
  try {
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (await exists(target)) return false;
    throw error;
  }
  return true;
}

async function readMarker(path: string): Promise<LegacyImportMarker | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    return typeof raw === 'object' &&
      raw !== null &&
      'version' in raw &&
      raw.version === 1 &&
      'completedAt' in raw &&
      typeof raw.completedAt === 'string'
      ? { version: 1, completedAt: raw.completedAt }
      : null;
  } catch {
    return null;
  }
}

/**
 * Copies every legacy cost folder into the root once. A copy already in the
 * root wins; a failed import leaves no marker, so the next start retries.
 */
export async function importLegacyCost(
  host: DaemonCostIndexHost,
  dataRoot: string,
  now: () => Date = () => new Date(),
): Promise<{ readonly entries: number; readonly retained: number } | null> {
  const { layout } = host;
  if ((await readMarker(layout.legacyImportPath)) !== null) return null;
  let entries = 0;
  let retained = 0;
  for (const base of ['workspaces', 'app-workspaces']) {
    for (const projectId of await directoryNames(join(dataRoot, base))) {
      const root = join(dataRoot, base, projectId);
      // Only the folder main files this project under; a stale twin stays.
      if ((await host.chatRoot(projectId)) !== root) continue;
      for (const storageKey of await directoryNames(join(root, 'cost'))) {
        if (
          await copyIfAbsent(
            join(root, 'cost', storageKey),
            layout.entryDir(projectId, storageKey),
          )
        )
          entries += 1;
      }
      for (const containerId of await directoryNames(
        join(root, 'archived-containers'),
      )) {
        if (
          await copyIfAbsent(
            join(root, 'archived-containers', containerId, 'cost'),
            layout.retainedDir(projectId, containerId),
          )
        )
          retained += 1;
      }
    }
  }
  await mkdir(layout.root, { recursive: true });
  const marker: LegacyImportMarker = {
    version: 1,
    completedAt: now().toISOString(),
  };
  await writeFileAtomically(
    layout.legacyImportPath,
    `${JSON.stringify(marker)}\n`,
  );
  return { entries, retained };
}

export async function summaryIncarnation(
  directory: string,
): Promise<string | null> {
  try {
    const raw: unknown = JSON.parse(
      await readFile(join(directory, 'summary.json'), 'utf8'),
    );
    return typeof raw === 'object' &&
      raw !== null &&
      'incarnation' in raw &&
      typeof raw.incarnation === 'string'
      ? raw.incarnation
      : null;
  } catch {
    return null;
  }
}

/** A partial list cannot prove that a live entry has gone away. */
async function liveStorageKeys(
  root: string,
  projectId: string,
): Promise<Set<string> | null> {
  const list = readWorktreeList(
    await readNodeW5File(join(root, 'worktrees.json')),
    projectId,
  );
  if (
    list.authority === 'unreadable' ||
    (list.authority === 'ok' && !list.complete)
  )
    return null;
  const keys = new Set(
    list.authority === 'ok' ? list.worktrees.map(worktreeStorageKeyOfRow) : [],
  );
  const file = await readNodeW5File(join(root, 'work-entries.json'));
  if (file.state === 'absent') return keys;
  if (file.state !== 'present') return null;
  const raw: unknown = JSON.parse(file.raw);
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.entries))
    return null;
  for (const entry of raw.entries) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      typeof entry.createdAt !== 'string'
    )
      return null;
    keys.add(entry.id);
  }
  return keys;
}

export interface CostCollectorHooks {
  /** First confirmed absence for each directory, scoped to this daemon. */
  readonly missingSince: Map<string, number>;
  /** Retire a live entry's writer state before its files go. */
  retireEntry(projectId: string, worktreeId: string): Promise<void>;
}

/**
 * Require repeated observations of absence. An inconclusive read, a new
 * capture or a daemon restart starts the grace period over.
 */
export async function collectOrphanedCost(
  host: DaemonCostIndexHost,
  hooks: CostCollectorHooks,
  now: () => Date = () => new Date(),
  graceMs: number = COST_GC_GRACE_MS,
): Promise<number> {
  const { layout } = host;
  const { missingSince } = hooks;
  const observedAt = now().getTime();
  const unseen = new Set(missingSince.keys());
  const expired = (directory: string, missing: boolean): boolean => {
    unseen.delete(directory);
    if (!missing) {
      missingSince.delete(directory);
      return false;
    }
    const first = missingSince.get(directory) ?? observedAt;
    missingSince.set(directory, first);
    return observedAt - first >= graceMs;
  };
  let removed = 0;
  for (const projectId of await directoryNames(layout.retainedRoot)) {
    for (const containerId of await directoryNames(
      join(layout.retainedRoot, projectId),
    )) {
      const scope = { kind: 'retained', projectId, containerId } as const;
      const directory = layout.retainedDir(projectId, containerId);
      await host.withRetainedLock(scope, async (): Promise<void> => {
        const manifest = await host
          .readManifest(projectId, containerId)
          .catch(() => undefined);
        const incarnation = manifest
          ? await summaryIncarnation(directory)
          : null;
        const missing =
          manifest === null ||
          (manifest !== undefined &&
            incarnation !== null &&
            incarnation !== manifest.createdAt);
        if (!expired(directory, missing)) return;
        await rm(directory, { recursive: true, force: true });
        missingSince.delete(directory);
        removed += 1;
      });
    }
  }
  for (const projectId of await directoryNames(layout.entriesRoot)) {
    const keys = await liveStorageKeys(
      await host.chatRoot(projectId),
      projectId,
    ).catch(() => null);
    for (const storageKey of await directoryNames(
      join(layout.entriesRoot, projectId),
    )) {
      const directory = layout.entryDir(projectId, storageKey);
      if (!expired(directory, keys !== null && !keys.has(storageKey))) continue;
      const worktreeId = worktreeIdForStorageKey(projectId, storageKey);
      await hooks.retireEntry(projectId, worktreeId);
      await rm(directory, { recursive: true, force: true });
      missingSince.delete(directory);
      removed += 1;
    }
  }
  for (const directory of unseen) missingSince.delete(directory);
  return removed;
}

async function directoryBytes(directory: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      total += await directoryBytes(path);
    } else if (entry.isFile()) {
      try {
        total += (await stat(path)).size;
      } catch {
        /* Gone between the listing and the stat. */
      }
    }
  }
  return total;
}

/** The sealed total a retained summary records, as the archive list showed it. */
function observedCostUsd(raw: unknown, incarnation: string): number | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const summary = raw as Record<string, unknown>;
  const totals = summary.totals;
  if (
    summary.version !== 1 ||
    summary.incarnation !== incarnation ||
    typeof summary.sealedAt !== 'string' ||
    typeof totals !== 'object' ||
    totals === null
  )
    return null;
  const usd = (totals as Record<string, unknown>).usd;
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null;
  const recorded =
    (Array.isArray(summary.chats) && summary.chats.length > 0) ||
    (Array.isArray(summary.pipelineRuns) && summary.pipelineRuns.length > 0) ||
    summary.unattached !== undefined;
  return recorded ? usd : null;
}

export interface RetainedCostRead {
  readonly containerId: string;
  readonly observedCostUsd: number | null;
  readonly bytes: number;
}

/**
 * A container's retained cost: from the root, or from its legacy folder
 * (read-only) when the import has not copied it yet.
 */
export async function readRetainedCost(
  host: DaemonCostIndexHost,
  projectId: string,
  containerId: string,
  incarnation: string,
): Promise<RetainedCostRead> {
  let directory = host.layout.retainedDir(projectId, containerId);
  let bytes = 0;
  if (await exists(directory)) {
    bytes = await directoryBytes(directory);
  } else {
    // A legacy folder is already counted inside the container's own bytes.
    directory = join(await host.containerDir(projectId, containerId), 'cost');
  }
  let raw: unknown = null;
  try {
    raw = JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8'));
  } catch {
    raw = null;
  }
  return {
    containerId,
    observedCostUsd: observedCostUsd(raw, incarnation),
    bytes,
  };
}
