import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listW5RootPresencePeerRecords } from '@canopy/core-platform/w5-root-presence';
import type { PlatformProcessInspection } from '@canopy/core-runtime';
import type { CanopyOwnerHandover } from '@canopy/core-runtime/node';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import { inspectDestructiveJournals } from '@canopy/core-runtime/node/w5/destructive-journal';
import { readW5RootEvidence } from '@canopy/core-runtime/node/w5/service-history';
import { hasUnfinishedRemoval } from './deferred-cleanup-exclusion';
import type { ServiceLastOwner } from './service-last-owner';

const PENDING_CLEANUPS_FILE = 'worktree-data-purges.json';
const APP_STARTUP_RECORDS = ['migrations.json', 'migrations.last-good.json'];
const INSPECTION_LIMIT_MS = 2_000;
const KINDS_WITHOUT_APP: ReadonlySet<string> = new Set(['daemon', 'cli']);

type Handover = Pick<
  CanopyOwnerHandover,
  'state' | 'ownerProcessGone' | 'ownerProcessInspected'
>;

export interface AppFreeService {
  checkFolder(dataRoot: string): Promise<void>;
  handoverComposed(handover: Handover | undefined): void;
  neverHadApp(): boolean;
  findGoneApp(): Promise<number | undefined>;
  isAppGone(ownerGeneration: number): boolean;
}

async function isAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return isErrnoException(error) && error.code === 'ENOENT';
  }
}

async function endWithin(work: Promise<void>, limitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
  });
  try {
    await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export function createAppFreeService({
  startedByApp,
  lastOwner,
}: {
  readonly startedByApp: boolean;
  readonly lastOwner: ServiceLastOwner | undefined;
}): AppFreeService {
  let hasNoAppRecords = false;
  let handover: Handover | undefined;
  const isAppGone = (generation: number): boolean => {
    if (startedByApp) return false;
    if (!handover) return false;
    if (handover.state().ownerGeneration !== generation) return false;
    if (generation === 0 && lastOwner?.kind !== 'process') return false;
    return handover.ownerProcessGone();
  };
  return {
    async checkFolder(dataRoot): Promise<void> {
      const absent = await Promise.all(
        APP_STARTUP_RECORDS.map((name) => isAbsent(join(dataRoot, name))),
      );
      hasNoAppRecords = absent.every(Boolean);
    },
    handoverComposed(composed): void {
      handover = composed;
    },
    neverHadApp(): boolean {
      if (startedByApp) return false;
      if (lastOwner?.kind !== 'none') return false;
      if (!hasNoAppRecords) return false;
      if (!handover) return false;
      const { owner, ownerGeneration } = handover.state();
      return owner === 'vacant' && ownerGeneration === 0;
    },
    async findGoneApp(): Promise<number | undefined> {
      if (!handover) return undefined;
      const { ownerGeneration } = handover.state();
      if (isAppGone(ownerGeneration)) return ownerGeneration;
      await endWithin(handover.ownerProcessInspected(), INSPECTION_LIMIT_MS);
      return isAppGone(ownerGeneration) ? ownerGeneration : undefined;
    },
    isAppGone,
  };
}

async function hasQueuedCleanup(
  dataRoot: string,
  projectId: string,
): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(join(dataRoot, PENDING_CLEANUPS_FILE), 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
  const saved: unknown = JSON.parse(text);
  if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.pending))
    return true;
  const rows: readonly unknown[] = saved.pending;
  return rows.some(
    (row) =>
      !isRecord(row) ||
      typeof row.projectId !== 'string' ||
      row.projectId === projectId,
  );
}

async function owesCleanup(
  dataRoot: string,
  projectId: string,
): Promise<boolean> {
  const { records, issues } = await inspectDestructiveJournals(dataRoot);
  return (
    issues.some(({ reason }) => reason === 'corrupt-file') ||
    records.some(
      ({ record }) =>
        record.workspaceId === projectId && record.cleanupRequired === true,
    )
  );
}

export async function mayHaveUnfinishedDeletion(
  dataRoot: string,
  projectId: string,
): Promise<boolean> {
  try {
    return (
      (await hasUnfinishedRemoval(dataRoot, projectId)) ||
      (await owesCleanup(dataRoot, projectId)) ||
      (await hasQueuedCleanup(dataRoot, projectId))
    );
  } catch {
    return true;
  }
}

async function hasOwnRecord(
  dataRoot: string,
  startIdentity: string,
): Promise<boolean> {
  const folder = join(dataRoot, 'w5-presence', 'peers');
  const records = await Promise.all(
    (await readdir(folder)).map((name) =>
      readW5RootEvidence(join(folder, name)),
    ),
  );
  return records.some(
    (record) =>
      isRecord(record) &&
      record.pid === process.pid &&
      record.startIdentity === startIdentity,
  );
}

export async function isNoAppRunning(
  dataRoot: string,
  inspect: (pid: number) => Promise<PlatformProcessInspection>,
): Promise<boolean> {
  try {
    const self = await inspect(process.pid);
    if (self.state !== 'running') return false;
    const others = await listW5RootPresencePeerRecords({ dataRoot, inspect });
    if (!others.every(({ hostKind }) => KINDS_WITHOUT_APP.has(hostKind)))
      return false;
    return await hasOwnRecord(dataRoot, self.startIdentity);
  } catch {
    return false;
  }
}
