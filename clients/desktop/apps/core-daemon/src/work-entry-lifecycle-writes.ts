import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
import {
  createSidebarGroupRegistryReconcilers,
  type SidebarGroupWorkEntryRow,
} from '@canopy/core-runtime/node/sidebar-groups/registry-reconcile';
import {
  readSidebarItemGroupsEnvelope,
  writeSidebarItemGroups,
} from '@canopy/core-runtime/node/sidebar-groups/sidecar-store';
import {
  createWorkEntryRepository,
  isWorkEntryRegistryRetired,
  workEntryProjectDeletedError,
  workEntryRegistryFencedLockPort,
  WorkEntryRemovalRefusedError,
  WorkEntryWorkspaceRefusedError,
  type WorkEntryRepository,
} from '@canopy/core-runtime/node/work-entries';
import type { WorkEntryRemovalHostTypes } from '@canopy/core-runtime/node/work-entries/archive-host-port';
import {
  parseWorkEntriesFile,
  type WorkEntryRegistryCodecRow,
} from '@canopy/core-runtime/node/work-entries/codec';
import {
  createCoreWorkEntryLifecycleWritesModule,
  createWorkEntryFullUpdateHandler,
  WorkEntryCreateRefusedError,
  type DaemonWorkEntryCreateHost,
  type DaemonWorkEntryDeleteHost,
  type DaemonWorkEntryDeletePrepared,
  type DaemonWorkEntryFullUpdateHost,
  type WorkEntryEmptyReuseInspection,
} from '@canopy/core-runtime/node/work-entries/daemon-lifecycle-writes';
import {
  evaluateDaemonStorageWrite,
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
  isBotProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import {
  isSidebarItemGroupId,
  type SidebarItemGroup,
} from '@canopy/protocol/sidebar';
import {
  assertExternalCoworkRoot,
  CoworkFolderMissingError,
} from '@canopy/core-runtime/node/workspace/cowork-folder';
import { daemonBotStorageAuthority } from './chat-repository-port';
import { daemonSidebarGroups } from './sidebar-group-ports';

/*
 * CAN-9912: core-daemon host for Work Entry lifecycle writes
 * (`core.workEntry.create`, full `core.workEntry.update` with title/status +
 * activity watermark, and `core.workEntry.delete`).
 *
 * A desktop with a recoverable owner holds the lifecycle guards while
 * this admitted writer commits under the same lock as W5 reorder and pin.
 */

const SHARED_CONTAINER_VIEWER_WORKSPACE_ID = 'shared-container-viewer';

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function orMissing<T>(read: Promise<T>, missing: T): Promise<T> {
  return read.catch((error: unknown) => {
    if (isEnoent(error)) return missing;
    throw error;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface DaemonWorkEntryLifecycleManifestRead {
  readonly authority: 'ok' | 'absent' | 'unavailable';
  readonly document?: Record<string, unknown>;
}

export interface DaemonWorkEntryLifecycleWritesOptions {
  readonly dataRoot: string;
  /** A handover-capable desktop supplies layout and retirement effects. */
  readonly desktopLifecycle?: boolean;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  readonly generateId?: () => string;
  /** Optional manifest reader; defaults to reading `<dataRoot>/workspaces/<id>/workspace.json`. */
  readonly readManifest?: (
    workspaceId: string,
  ) => Promise<DaemonWorkEntryLifecycleManifestRead>;
  /** Optional index check; defaults to reading `<dataRoot>/workspaces/index.json`. */
  readonly isIndexed?: (workspaceId: string) => Promise<boolean | null>;
  /** Optional custom Bot task-admission hook (defaults to daemonBotStorageAuthority check). */
  readonly assertBotAdmitsNewTask?: (workspaceId: string) => Promise<void>;
  /** Optional Cowork external-folder presence check. */
  readonly assertCoworkFolderPresent?: (workspaceId: string) => Promise<void>;
  /** Optional empty-entry reuse inspection port (panel layout + chat history). */
  readonly inspectEmptyCandidate?: (
    workspaceId: string,
    row: WorkEntryRegistryCodecRow,
  ) => Promise<WorkEntryEmptyReuseInspection>;
  /** Optional panel-layout mode seeding hook for newly created Cowork entries. */
  readonly seedPanelLayoutMode?: (
    workspaceId: string,
    entryId: string,
  ) => Promise<void>;
  /** Optional lifecycle-guard wrapper (runtime-start reservation + archive lock) for title/status update. */
  readonly runWithLifecycleGuards?: <T>(
    workspaceId: string,
    entryId: string,
    work: () => Promise<T>,
  ) => Promise<T>;
  /** Optional prepared-deletion port for `core.workEntry.delete` teardown. */
  readonly withPreparedDeletion?: <R>(
    workspaceId: string,
    entryId: string,
    repository: WorkEntryRepository<WorkEntryRegistryCodecRow>,
    run: (
      prepared: DaemonWorkEntryDeletePrepared<WorkEntryRemovalHostTypes>,
    ) => Promise<R>,
  ) => Promise<R>;
  /** Optional sidebar-group ordering override. */
  readonly orderGroups?: (state: {
    groups: SidebarItemGroup[];
    order: string[];
  }) => SidebarItemGroup[];
  /** Include full `core.workEntry.update` in the module (standalone/test composition only). */
  readonly includeFullUpdate?: boolean;
}

async function defaultReadManifest(
  workspacesRoot: string,
  workspaceId: string,
): Promise<DaemonWorkEntryLifecycleManifestRead> {
  const manifestPath = join(workspacesRoot, workspaceId, 'workspace.json');
  const raw = await orMissing(readFile(manifestPath, 'utf8'), null);
  if (raw === null) return { authority: 'absent' };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { authority: 'unavailable' };
    return { authority: 'ok', document: parsed };
  } catch {
    return { authority: 'unavailable' };
  }
}

async function defaultIsIndexed(
  workspacesRoot: string,
  workspaceId: string,
): Promise<boolean | null> {
  const indexPath = join(workspacesRoot, 'index.json');
  const raw = await orMissing(readFile(indexPath, 'utf8'), null);
  if (raw === null) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.workspaces)) return null;
    return parsed.workspaces.some(
      (entry) => isRecord(entry) && entry.id === workspaceId,
    );
  } catch {
    return null;
  }
}

export interface DaemonWorkEntryLifecycleHosts {
  readonly repository: WorkEntryRepository<WorkEntryRegistryCodecRow>;
  readonly createHost: DaemonWorkEntryCreateHost;
  readonly fullUpdateHost: DaemonWorkEntryFullUpdateHost;
  readonly deleteHost: DaemonWorkEntryDeleteHost;
  readonly fullUpdateHandler: ReturnType<
    typeof createWorkEntryFullUpdateHandler
  >;
}

export function desktopWorkEntryWriterAdmitted(
  ownership: readonly StorageOwnershipRow[],
): boolean {
  return (
    evaluateDaemonStorageWrite('work_entries', ownership).allowed &&
    ownership
      .find((row) => row.id === 'work_entries')
      ?.admittedWriters?.includes(
        'apps/core-daemon/src/work-entry-lifecycle-writes.ts',
      ) === true
  );
}

export function createDaemonWorkEntryLifecycleHosts(
  options: DaemonWorkEntryLifecycleWritesOptions,
): DaemonWorkEntryLifecycleHosts {
  const ownership: readonly StorageOwnershipRow[] =
    options.ownership ?? STORAGE_OWNERSHIP;
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const appWorkspacesRoot = join(options.dataRoot, 'app-workspaces');
  const bots = daemonBotStorageAuthority(options.dataRoot);
  const orderGroups =
    options.orderGroups ?? daemonSidebarGroups(options.dataRoot).orderGroups;

  const readManifest =
    options.readManifest ??
    ((workspaceId: string): Promise<DaemonWorkEntryLifecycleManifestRead> =>
      defaultReadManifest(workspacesRoot, workspaceId));
  const isIndexed =
    options.isIndexed ??
    ((workspaceId: string): Promise<boolean | null> =>
      defaultIsIndexed(workspacesRoot, workspaceId));

  const registryPath = (workspaceId: string): string =>
    join(
      isBotProjectId(workspaceId) ? appWorkspacesRoot : workspacesRoot,
      workspaceId,
      'work-entries.json',
    );
  const exists = (targetPath: string): Promise<boolean> =>
    orMissing(
      stat(targetPath).then(() => true),
      false,
    );
  const guard = (targetPath: string): Promise<void> => {
    const workspaceId = basename(dirname(targetPath));
    return isCustomBotProject(workspaceId)
      ? bots.guardStorage(workspaceId, [targetPath])
      : Promise.resolve();
  };
  const assertWriteAdmitted = (): void => {
    const admitted = options.desktopLifecycle
      ? desktopWorkEntryWriterAdmitted(ownership)
      : evaluateStorageWrite('work_entries', 'daemon', ownership).allowed;
    if (!admitted) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workEntry.workspaceUnavailable',
        message: 'The Work Entry lifecycle writer is unavailable.',
        retry: { kind: 'never' },
      });
    }
  };
  const liveness = async (workspaceId: string): Promise<boolean | null> => {
    const path = registryPath(workspaceId);
    if (await isWorkEntryRegistryRetired(path)) {
      return false;
    }
    if (isBotProjectId(workspaceId)) {
      return true;
    }
    if (!(await exists(dirname(path)))) {
      return false;
    }
    return isIndexed(workspaceId);
  };
  const sidecar = (workspaceId: string): string =>
    join(dirname(registryPath(workspaceId)), 'sidebar-item-groups.json');
  const fencedLock = workEntryRegistryFencedLockPort(registryPath, 'refuse');
  // The built-in Bot has no provisioning step before its first task.
  const advisorLock = workEntryRegistryFencedLockPort(registryPath, 'install');

  const reconcilers = createSidebarGroupRegistryReconcilers<
    never,
    WorkEntryRegistryCodecRow
  >({
    parseGroupId: (groupId) => {
      if (!isSidebarItemGroupId(groupId)) {
        throw new Error('Invalid sidebar group id');
      }
    },
    orderGroups: (state) => orderGroups(state),
    readEnvelope: async (workspaceId) => {
      await guard(sidecar(workspaceId));
      try {
        return await readSidebarItemGroupsEnvelope(workspaceId);
      } catch (error) {
        if (
          !options.desktopLifecycle &&
          error instanceof Error &&
          error.message === 'Sidebar group sidecar store is not configured'
        ) {
          return null;
        }
        throw error;
      }
    },
    write: async (workspaceId, groups, inventory) => {
      await guard(sidecar(workspaceId));
      try {
        await writeSidebarItemGroups(workspaceId, groups, inventory);
      } catch (error) {
        if (
          !options.desktopLifecycle &&
          error instanceof Error &&
          error.message === 'Sidebar group sidecar store is not configured'
        ) {
          return;
        }
        throw error;
      }
    },
    readSortMode: async (workspaceId) => {
      const read = await readManifest(workspaceId);
      return read.document?.itemSortMode === 'last-updated'
        ? 'last-updated'
        : 'manual';
    },
    readWorkEntries: (workspaceId) => repository.readStrict(workspaceId),
    readPreference: () => Promise.resolve(false),
    requireAppliedInventory: () => Promise.resolve(),
    stackUnits: () => [],
  });

  const repository: WorkEntryRepository<WorkEntryRegistryCodecRow> =
    createWorkEntryRepository({
      registryPath,
      io: {
        readText: (path) => orMissing(readFile(path, 'utf8'), null),
        exists,
        async mkdirParent(path) {
          await guard(path);
          if (path === registryPath(APP_ADVISOR_PROJECT_ID))
            await mkdir(dirname(path), { recursive: true });
        },
        tempPath: (path) =>
          join(dirname(path), `.work-entries-${randomUUID()}.tmp`),
        async writeFile(path, data) {
          await guard(path);
          await writeFile(path, data, 'utf8');
        },
        rename: (source, target, renameOptions) =>
          renameWithRetry(source, target, renameOptions),
        async unlink(path) {
          await guard(path);
          await unlink(path);
        },
      },
      codec: {
        parse: parseWorkEntriesFile,
        serialize: (file) => JSON.stringify(file, null, 2),
      },
      reconciler: () => reconcilers.workEntries,
      assertWriter: assertWriteAdmitted,
      async lock(workspaceId, work) {
        try {
          await guard(registryPath(workspaceId));
        } catch (error) {
          return work(() => {
            throw error;
          });
        }
        const assertLive = async (): Promise<void> => {
          const live = await liveness(workspaceId);
          if (live === null) {
            throw new WorkEntryWorkspaceRefusedError(
              'workspaceUnavailable',
              new Error(`The workspace index cannot list ${workspaceId}`),
            );
          }
          if (!live) throw workEntryProjectDeletedError(workspaceId);
        };
        const lock =
          workspaceId === APP_ADVISOR_PROJECT_ID ? advisorLock : fencedLock;
        return lock(workspaceId, async (prepare) => {
          if (!isBotProjectId(workspaceId)) await assertLive();
          return work(async (createParent) => {
            await prepare(createParent);
            await assertLive();
          });
        });
      },
    });

  const resolveWorkspace = async (workspaceId: string): Promise<string> => {
    if (isBotProjectId(workspaceId)) return workspaceId;
    const read = await readManifest(workspaceId);
    if (!read.document) {
      throw new WorkEntryWorkspaceRefusedError(
        'workspaceUnavailable',
        new Error(`Cowork project ${workspaceId} is not registered`),
      );
    }
    if (read.document.type !== 'cowork') {
      throw new WorkEntryWorkspaceRefusedError(
        'notWorkEntryWorkspace',
        new Error(`Project ${workspaceId} is not a cowork project`),
      );
    }
    return workspaceId;
  };

  const isRetired = async (workspaceId: string): Promise<boolean> =>
    (await liveness(workspaceId)) === false;

  const createHost: DaemonWorkEntryCreateHost = {
    resolveWorkspace,
    assertBotAdmitsNewTask: async (workspaceId) => {
      if (options.assertBotAdmitsNewTask) {
        await options.assertBotAdmitsNewTask(workspaceId);
        return;
      }
      if (!isCustomBotProject(workspaceId)) return;
      try {
        await bots.gitHome(workspaceId);
        await bots.guardStorage(workspaceId, [registryPath(workspaceId)]);
      } catch (error) {
        const err =
          error instanceof Error ? error : new Error('Bot cannot accept tasks');
        throw new WorkEntryCreateRefusedError('botUnavailable', err);
      }
    },
    assertCoworkFolderPresent: async (workspaceId) => {
      if (options.assertCoworkFolderPresent) {
        await options.assertCoworkFolderPresent(workspaceId);
        return;
      }
      const root = (await readManifest(workspaceId)).document?.externalPath;
      if (typeof root === 'string' && root) {
        try {
          await assertExternalCoworkRoot(workspaceId, root);
        } catch (error) {
          if (error instanceof CoworkFolderMissingError)
            throw new WorkEntryCreateRefusedError(
              'folderMissing',
              error,
              error.folderName,
            );
          throw error;
        }
      }
    },
    ...(options.inspectEmptyCandidate
      ? { inspectEmptyCandidate: options.inspectEmptyCandidate }
      : {}),
    ...(options.seedPanelLayoutMode
      ? { seedPanelLayoutMode: options.seedPanelLayoutMode }
      : {}),
    isRetired,
    assertWriteAdmitted,
    repository,
    ...(options.now ? { now: options.now } : {}),
    ...(options.generateId ? { generateId: options.generateId } : {}),
  };

  const fullUpdateHost: DaemonWorkEntryFullUpdateHost = {
    resolveWorkspace,
    ...(options.runWithLifecycleGuards
      ? { runWithLifecycleGuards: options.runWithLifecycleGuards }
      : {}),
    isRetired,
    assertWriteAdmitted,
    repository,
    ...(options.now ? { now: options.now } : {}),
  };

  const deleteHost: DaemonWorkEntryDeleteHost = {
    assertWriteAdmitted,
    assertWritableScope: (workspaceId) => {
      if (workspaceId === SHARED_CONTAINER_VIEWER_WORKSPACE_ID) {
        return Promise.reject(
          new WorkEntryRemovalRefusedError(
            'readOnlyScope',
            new Error('This workspace is read-only and cannot delete entries.'),
          ),
        );
      }
      return Promise.resolve();
    },
    resolveWorkspace,
    isRetired,
    ...(options.desktopLifecycle && {
      async commitArchivedRemoval(
        workspaceId,
        entryId,
        expectedCreatedAt,
        locked,
        onInstalled,
      ) {
        await repository.transact(workspaceId, async (tx) => {
          const file = await tx.read();
          const row = file.entries.find((entry) => entry.id === entryId);
          if (!row) throw new Error(`Unknown work entry ${entryId}`);
          const path = join(
            dirname(registryPath(workspaceId)),
            'archived-containers',
            entryId,
            'container.json',
          );
          if (isCustomBotProject(workspaceId))
            await bots.guardStorage(workspaceId, [path]);
          const manifest: unknown = JSON.parse(await readFile(path, 'utf8'));
          if (
            row.createdAt !== expectedCreatedAt ||
            !isRecord(manifest) ||
            manifest.version !== 1 ||
            manifest.kind !== 'work-entry' ||
            manifest.projectId !== workspaceId ||
            manifest.id !== entryId ||
            manifest.createdAt !== expectedCreatedAt ||
            typeof manifest.archivedAt !== 'string' ||
            (locked && !manifest.lockedAt)
          ) {
            throw new Error('The Work Entry changed before deletion.');
          }
          const firstTask =
            isBotProjectId(workspaceId) &&
            entryId ===
              `task-${workspaceId.slice(BOT_PROJECT_ID_PREFIX.length)}`;
          await tx.write(
            {
              ...file,
              entries: file.entries.filter((entry) => entry.id !== entryId),
              ...(firstTask && { firstTaskCommitted: true as const }),
            },
            { onInstalled },
          );
        });
      },
    }),
    withPreparedDeletion: async (workspaceId, entryId, run) => {
      if (!options.withPreparedDeletion) {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'Work Entry deletion teardown ports are not composed on this daemon yet.',
          retry: { kind: 'never' },
        });
      }
      return options.withPreparedDeletion(
        workspaceId,
        entryId,
        repository,
        run,
      );
    },
  };

  return {
    repository,
    createHost,
    fullUpdateHost,
    deleteHost,
    fullUpdateHandler: createWorkEntryFullUpdateHandler(fullUpdateHost),
  };
}

/**
 * Composes `core.workEntry.create` and `core.workEntry.delete` (plus optional
 * full `core.workEntry.update` in standalone composition) for `core-daemon`.
 */
export function createDaemonWorkEntryLifecycleWritesModule(
  options: DaemonWorkEntryLifecycleWritesOptions,
): RuntimeModule {
  const hosts = createDaemonWorkEntryLifecycleHosts(options);
  return createCoreWorkEntryLifecycleWritesModule({
    createHost: hosts.createHost,
    deleteHost: hosts.deleteHost,
    ...(options.includeFullUpdate
      ? { fullUpdateHost: hosts.fullUpdateHost }
      : {}),
  });
}

export type { SidebarGroupWorkEntryRow };
