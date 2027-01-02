import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  acquireW5DesktopDeleteGate,
  W5DesktopDeleteAdmissionError,
  type W5DesktopDeleteGate,
} from '@canopy/core-platform/w5-process-file-lock';
import type {
  PlatformOperatingSystem,
  RuntimeService,
} from '@canopy/core-runtime';
import { archiveStorageRevision } from '@canopy/core-runtime/node/archive/storage-revision';
import {
  isArchiveDeletionAside,
  isValidId,
  isWindowsDeviceName,
} from '@canopy/core-runtime/node/identifiers';
import type { KeyedAsyncLock } from '@canopy/core-runtime/node/keyed-async-lock';
import {
  notifyLedgerContainerPurged,
  notifyLedgerContainerRestored,
  recordLedgerRestoreIntent,
} from '@canopy/core-runtime/node/ledger/lifecycle';
import {
  ledgerIncarnationRetiredByPurge,
  ledgerRestoreMappingOf,
} from '@canopy/core-runtime/node/ledger/lifecycle-containers';
import { isErrnoException } from '@canopy/core-runtime/node/type-guards';
import {
  inspectDestructiveJournals,
  lifecycleJournalSlotName,
} from '@canopy/core-runtime/node/w5/destructive-journal';
import { parseWorkEntriesFile } from '@canopy/core-runtime/node/work-entries/codec';
import {
  evaluateDaemonStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { isArchivedContainerExpired } from '@canopy/protocol/archive-retention';
import type { ArchiveStorageTarget } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import {
  removeConfinedArchiveContainerDirectory,
  removeQuarantinedArchiveDirectory,
} from './archive-delete';
import {
  isArchivedContainerManifest,
  type ArchivedManifest,
} from './archive-reads-source';
import {
  resolveArchiveRoot,
  resolveTarget,
  type ResolvedTarget,
} from './archive-storage-target';

const FIRST_SWEEP_DELAY_MS = 5_000;
const SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1_000;
const APP_RUNNING_RETRY_MS = 5 * 60 * 1_000;
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400] as const;
const SET_ASIDE_PREFIX = 'set-aside-';
const SET_ASIDE_SCOPE = /^set-aside-([a-f0-9]{64})-[a-f0-9]{64}-/;

export interface ExpiredArchiveCleanupOptions {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly locks: Pick<KeyedAsyncLock, 'run'>;
  readonly warn?: (message: string, error: unknown) => void;
}

type ArchiveScope = Pick<ArchiveStorageTarget, 'workspaceId' | 'appManaged'>;
type SweepOutcome = 'settled' | 'app-running';

function warnOnStderr(message: string, error: unknown): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message, error: isErrnoException(error) ? error.code : 'unexpected' })}\n`,
  );
}

async function orAbsent<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function archiveScopes(dataRoot: string): Promise<ArchiveScope[]> {
  const projects = await orAbsent(
    readdir(join(dataRoot, 'workspaces'), { withFileTypes: true }),
  );
  return [
    { workspaceId: APP_ADVISOR_PROJECT_ID, appManaged: true },
    ...(projects ?? [])
      .filter(
        (entry) =>
          entry.isDirectory() &&
          isValidId(entry.name) &&
          !isWindowsDeviceName(entry.name) &&
          entry.name !== APP_ADVISOR_PROJECT_ID,
      )
      .map(({ name }) => ({ workspaceId: name, appManaged: false })),
  ];
}

function isExpiredWorkEntry(manifest: ArchivedManifest): boolean {
  return (
    manifest.version === 1 &&
    manifest.kind === 'work-entry' &&
    isArchivedContainerExpired(manifest, Date.now())
  );
}

async function readExpiredTarget(
  scope: ArchiveScope,
  root: string,
  archiveId: string,
): Promise<ArchiveStorageTarget | null> {
  const directory = join(root, archiveId);
  const identity = await orAbsent(lstat(directory));
  const raw = await orAbsent(
    readFile(join(directory, 'container.json'), 'utf8'),
  );
  if (identity === null || raw === null) return null;
  const manifest: unknown = JSON.parse(raw);
  if (
    !isArchivedContainerManifest(manifest) ||
    manifest.id !== archiveId ||
    manifest.projectId !== scope.workspaceId ||
    !isExpiredWorkEntry(manifest)
  )
    return null;
  return {
    ...scope,
    archiveId,
    expectedCreatedAt: manifest.createdAt,
    expectedRevision: archiveStorageRevision(identity, raw),
  };
}

async function hasUnfinishedRemoval(
  dataRoot: string,
  workspaceId: string,
): Promise<boolean> {
  const { records, issues } = await inspectDestructiveJournals(dataRoot);
  if (
    issues.some(
      ({ path }) =>
        path === 'w5/destructive-lifecycles' ||
        LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(basename(path)),
    ) ||
    records.some(
      ({ record }) =>
        record.workspaceId === workspaceId &&
        (record.state !== 'completed' || record.cleanupRequired === true),
    )
  )
    return true;
  const setAside = await orAbsent(
    readdir(join(dataRoot, 'w5', 'quarantined-lifecycles')),
  );
  const workspaceKey = basename(lifecycleJournalSlotName(workspaceId), '.json');
  return (setAside ?? []).some((name) => {
    if (!name.startsWith(SET_ASIDE_PREFIX)) return false;
    const scope = SET_ASIDE_SCOPE.exec(name);
    return scope === null || scope[1] === workspaceKey;
  });
}

async function isStillListed(
  root: string,
  manifest: ArchivedManifest,
): Promise<boolean> {
  const raw = await orAbsent(
    readFile(join(root, '..', 'work-entries.json'), 'utf8'),
  );
  return (
    raw !== null &&
    parseWorkEntriesFile(raw).entries.some(
      ({ id, createdAt }) =>
        id === manifest.id && createdAt === manifest.createdAt,
    )
  );
}

async function secureLedgerRestore(
  manifest: ArchivedManifest,
): Promise<boolean> {
  const mapping = ledgerRestoreMappingOf(manifest);
  if (mapping === null) return true;
  const recording = await recordLedgerRestoreIntent(
    mapping.archived,
    mapping.restored,
  );
  if (recording === 'not_durable') return false;
  notifyLedgerContainerRestored(mapping.archived, mapping.restored);
  return true;
}

async function mayRemove(
  dataRoot: string,
  { root, directory, manifest }: ResolvedTarget,
): Promise<boolean> {
  return (
    isExpiredWorkEntry(manifest) &&
    (await orAbsent(lstat(join(directory, 'git-state.staged.json')))) ===
      null &&
    !(await hasUnfinishedRemoval(dataRoot, manifest.projectId)) &&
    (manifest.restoredTo !== undefined ||
      !(await isStillListed(root, manifest))) &&
    (await secureLedgerRestore(manifest))
  );
}

async function acquireAppExclusion(
  dataRoot: string,
): Promise<W5DesktopDeleteGate | null> {
  try {
    return await acquireW5DesktopDeleteGate(dataRoot, 'delete');
  } catch (error) {
    if (error instanceof W5DesktopDeleteAdmissionError) return null;
    throw error;
  }
}

async function removeExpired(
  { dataRoot }: ExpiredArchiveCleanupOptions,
  target: ArchiveStorageTarget,
  signal: AbortSignal,
): Promise<SweepOutcome> {
  signal.throwIfAborted();
  const exclusion = await acquireAppExclusion(dataRoot);
  if (exclusion === null) return 'app-running';
  let excluding = true;
  const admitApp = (): void => {
    if (!excluding) return;
    excluding = false;
    exclusion.close();
  };
  try {
    const resolved = await resolveTarget(dataRoot, target);
    if (!(await mayRemove(dataRoot, resolved))) return 'settled';
    signal.throwIfAborted();
    try {
      await removeConfinedArchiveContainerDirectory({
        archiveRootPath: resolved.root,
        canonicalArchiveRoot: resolved.root,
        archiveRootIdentity: resolved.archiveRootIdentity,
        containerDirPath: resolved.directory,
        containerIdentity: resolved.containerIdentity,
        archiveId: target.archiveId,
        renameRetryDelaysMs: RENAME_RETRY_DELAYS_MS,
        onQuarantined: admitApp,
        signal,
      });
    } finally {
      const retired = ledgerIncarnationRetiredByPurge(resolved.manifest);
      if (
        retired !== null &&
        (await orAbsent(lstat(resolved.directory))) === null
      )
        notifyLedgerContainerPurged(retired);
    }
    return 'settled';
  } finally {
    admitApp();
  }
}

export async function sweepExpiredWorkEntryArchives(
  options: ExpiredArchiveCleanupOptions,
  signal: AbortSignal,
): Promise<SweepOutcome> {
  const { dataRoot, locks, platform, warn = warnOnStderr } = options;
  if (
    !evaluateDaemonStorageWrite(
      'archived_containers',
      options.ownership ?? STORAGE_OWNERSHIP,
      platform,
    ).allowed
  )
    return 'settled';
  let outcome: SweepOutcome = 'settled';
  const attempt = async (
    message: string,
    work: () => Promise<void>,
  ): Promise<void> => {
    if (signal.aborted) return;
    try {
      await work();
    } catch (error) {
      if (!signal.aborted) warn(message, error);
    }
  };
  for (const scope of await archiveScopes(dataRoot)) {
    const { workspaceId } = scope;
    await attempt("Couldn't check a project's expired archives.", async () => {
      const resolved = await orAbsent(resolveArchiveRoot(dataRoot, scope));
      if (resolved === null) return;
      const { root, archiveRootIdentity } = resolved;
      for (const { name } of await readdir(root, { withFileTypes: true })) {
        if (isArchiveDeletionAside(name))
          await attempt("Couldn't finish removing a deleted archive.", () =>
            locks.run(
              workspaceId,
              async () => {
                const asidePath = join(root, name);
                const asideIdentity = await orAbsent(lstat(asidePath));
                if (!asideIdentity?.isDirectory()) return;
                await removeQuarantinedArchiveDirectory({
                  archiveRootPath: root,
                  canonicalArchiveRoot: root,
                  archiveRootIdentity,
                  asidePath,
                  asideIdentity,
                  signal,
                });
              },
              signal,
            ),
          );
        else if (isValidId(name) && !isWindowsDeviceName(name))
          await attempt(
            "Couldn't remove an expired archive; it was left in place.",
            async () => {
              const target = await readExpiredTarget(scope, root, name);
              if (target === null) return;
              const removal = await locks.run(
                workspaceId,
                () => removeExpired(options, target, signal),
                signal,
              );
              if (removal === 'app-running') outcome = removal;
            },
          );
      }
    });
  }
  return outcome;
}

export function expiredArchiveCleanupService(
  options: ExpiredArchiveCleanupOptions,
): RuntimeService {
  const stopping = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const schedule = (delayMs: number): void => {
    if (stopping.signal.aborted) return;
    timer = setTimeout(() => {
      running = sweepExpiredWorkEntryArchives(options, stopping.signal)
        .catch((error: unknown): SweepOutcome => {
          (options.warn ?? warnOnStderr)(
            "Couldn't check for expired archives.",
            error,
          );
          return 'settled';
        })
        .then((outcome) =>
          schedule(
            outcome === 'app-running'
              ? APP_RUNNING_RETRY_MS
              : SWEEP_INTERVAL_MS,
          ),
        );
    }, delayMs);
    timer.unref();
  };
  return {
    name: 'core.archive.storage.expiry',
    plane: 'core',
    required: false,
    start: () => schedule(FIRST_SWEEP_DELAY_MS),
    stop: {
      4: async (): Promise<void> => {
        stopping.abort();
        clearTimeout(timer);
        await running;
      },
    },
  };
}
