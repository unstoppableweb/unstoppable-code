import { randomUUID } from 'node:crypto';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  isBotProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import {
  isSidebarItemGroupId,
  type SidebarItemGroup,
} from '@canopy/protocol/sidebar';
import type {
  CanopyCallerDescriptor,
  CoreWorkEntryListParams,
  CoreWorkEntryListResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { STORAGE_OWNERSHIP } from '../../storage/storage-ownership.generated';
import type { StorageOwnershipRow } from '../../storage/writer-authority';
import {
  createSidebarGroupRegistryReconcilers,
  type SidebarGroupWorkEntryRow,
} from '../sidebar-groups/registry-reconcile';
import {
  readSidebarItemGroupsEnvelope,
  writeSidebarItemGroups,
} from '../sidebar-groups/sidecar-store';
import { isErrnoException } from '../type-guards';
import { parseWorkEntriesFile, type WorkEntryRegistryCodecRow } from './codec';
import { createWorkEntryFullUpdateHandler } from './daemon-lifecycle-writes';
import { streamWorkEntriesForSidebarGroups } from './streaming-sidebar-projection';
import { workEntryProjectDeletedError } from './registry';
import {
  createWorkEntryLifecycleHandlers,
  WorkEntryWorkspaceRefusedError,
  type WorkEntryLifecycleHost,
} from './lifecycle';
import {
  isWorkEntryRegistryRetired,
  workEntryRegistryFencedLockPort,
} from './registry-retired';
import {
  createWorkEntryRepository,
  type WorkEntryRegistryIo,
  type WorkEntryRepository,
} from './repository';

// core-daemon's Work Entry reorder and update for the proven peer (CAN-9912 L6
// W5) and the Cowork Auto Delete baseline (CAN-10387): a co-writer beside
// main, under the registry lockfile and retired marker. Its read-only list
// reads the same file without the lock, as main does: every install is an
// atomic rename. Main holds the runtime-start reservation and archive lock
// across a title or status update.

export const W5_HOSTED_WORK_ENTRY_OPERATIONS = [
  'core.workEntry.reorder',
  'core.workEntry.list',
  'core.workEntry.update',
];

export const DAEMON_WORK_ENTRY_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = ['core.workEntry.write', 'core.workEntry.read'];

const MODULE = 'packages/core-runtime/src/node/work-entries/daemon-host.ts';
const ROWS: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP;

export interface W5WorkEntryHostDeps {
  /** `<data>/app-workspaces`, where Bot registries and group files sit. */
  readonly appWorkspacesRoot: string;
  readonly rename: WorkEntryRegistryIo['rename'];
  /** Electron main's `guardBotStorage`: refuses a custom Bot's write it would. */
  guardBotStorage(
    workspaceId: string,
    targets: readonly string[],
  ): Promise<void>;
}

export interface W5WorkEntryHostOptions extends W5WorkEntryHostDeps {
  readonly root: string;
  readManifest(
    workspaceId: string,
  ): Promise<{ authority: string; document?: Record<string, unknown> }>;
  isIndexed(workspaceId: string): Promise<boolean | null>;
  orderGroups(state: {
    groups: SidebarItemGroup[];
    order: string[];
    pinnedIds?: ReadonlySet<string>;
  }): SidebarItemGroup[];
}

const orMissing = <T>(read: Promise<T>, missing: T): Promise<T> =>
  read.catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'ENOENT') return missing;
    throw error;
  });

/** A list refusal, typed; main then reads the registry itself. */
function listRefusal(error: unknown): never {
  const refused = error instanceof WorkEntryWorkspaceRefusedError;
  throw new CanopyOperationError(
    refused && error.refusal === 'notWorkEntryWorkspace'
      ? {
          kind: 'failed_precondition',
          code: 'core.workEntry.notWorkEntryWorkspace',
          message: error.message,
          retry: { kind: 'never' },
        }
      : {
          kind: 'unavailable',
          code: refused
            ? 'core.workEntry.workspaceUnavailable'
            : 'core.workEntry.registryUnreadable',
          message: refused
            ? error.message
            : 'The Work Entry registry could not be read',
          retry: { kind: 'same_request' },
        },
    refused ? error.hostError : error,
  );
}

export interface W5WorkEntryHost {
  readonly handlers: Pick<
    ReturnType<typeof createWorkEntryLifecycleHandlers>,
    'core.workEntry.reorder' | 'core.workEntry.update'
  > & {
    'core.workEntry.list': (
      params: CoreWorkEntryListParams,
    ) => Promise<CoreWorkEntryListResult>;
  };
  /**
   * Main's `touchAllWorkEntries`: stamps every row's `lastTouchedAt` with
   * `touchedAt`, under the registry lock, for a Cowork save that turns Auto
   * Delete on (CAN-10387). A retired, missing or unindexed workspace refuses.
   */
  touchAll(
    workspaceId: string,
    touchedAt: string,
    options?: { readonly assertCanCommit?: () => void },
  ): Promise<void>;
  /** Read-only Work Entry grouping projection, for `core.sidebar.group.list` (CAN-9905). */
  readEntries(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<readonly SidebarGroupWorkEntryRow[]>;
  /**
   * Main's `removeUnstartedWorkEntry`: removes only the matching incarnation
   * when `isEmpty()` confirms the entry's chat scope holds no live or archived
   * chats, under the registry lock and retired marker (CAN-9912 L6).
   */
  removeIfUnstarted(
    workspaceId: string,
    entryId: string,
    createdAt: string,
    options: { readonly isEmpty: () => Promise<boolean> },
  ): Promise<boolean>;
}

export function createW5WorkEntryHost(
  options: W5WorkEntryHostOptions,
): W5WorkEntryHost {
  // As Electron main's `getWorkspaceWorkEntriesFilePath`.
  const registryPath = (workspaceId: string): string =>
    join(
      isBotProjectId(workspaceId) ? options.appWorkspacesRoot : options.root,
      workspaceId,
      'work-entries.json',
    );
  const exists = (path: string): Promise<boolean> =>
    orMissing(
      stat(path).then(() => true),
      false,
    );
  // A custom Bot's registry, lockfile and group sidecar writes: guard first.
  const guard = (path: string): Promise<void> => {
    const workspaceId = basename(dirname(path));
    return isCustomBotProject(workspaceId)
      ? options.guardBotStorage(workspaceId, [path])
      : Promise.resolve();
  };
  // `false`: deleted (retired by another process, its folder gone, or a
  // Cowork workspace the index no longer lists); `null`: the index can't
  // tell. One index read per check.
  const liveness = async (workspaceId: string): Promise<boolean | null> => {
    const path = registryPath(workspaceId);
    if (
      (await isWorkEntryRegistryRetired(path)) ||
      !(await exists(dirname(path)))
    )
      return false;
    return isBotProjectId(workspaceId) || options.isIndexed(workspaceId);
  };
  const sidecar = (workspaceId: string): string =>
    join(dirname(registryPath(workspaceId)), 'sidebar-item-groups.json');
  const fencedLock = workEntryRegistryFencedLockPort(registryPath, 'refuse');
  const reconcilers = createSidebarGroupRegistryReconcilers<
    never,
    WorkEntryRegistryCodecRow
  >({
    parseGroupId: (groupId) => {
      if (!isSidebarItemGroupId(groupId))
        throw new Error('Invalid sidebar group id');
    },
    orderGroups: (state) => options.orderGroups(state),
    readEnvelope: async (workspaceId) => {
      await guard(sidecar(workspaceId));
      return readSidebarItemGroupsEnvelope(workspaceId);
    },
    write: async (workspaceId, groups, inventory) => {
      await guard(sidecar(workspaceId));
      return writeSidebarItemGroups(workspaceId, groups, inventory);
    },
    readSortMode: async (workspaceId) => {
      const read = await options.readManifest(workspaceId);
      return read.document?.itemSortMode === 'last-updated'
        ? 'last-updated'
        : 'manual';
    },
    readWorkEntries: (workspaceId) => repository.readStrict(workspaceId),
    // Work Entry reconciles use neither.
    readPreference: () => Promise.resolve(false),
    requireAppliedInventory: () => Promise.resolve(),
    stackUnits: () => [],
  });
  // The work_entries row must still name the daemon a co-writer.
  const assertWriteAdmitted = (): void => {
    const row = ROWS.find(({ id }) => id === 'work_entries');
    if (
      !row?.currentWriters.includes('daemon') ||
      !row.admittedWriters?.includes(MODULE)
    )
      throw new Error('core-daemon is not an admitted Work Entry writer');
  };
  const repository: WorkEntryRepository<WorkEntryRegistryCodecRow> =
    createWorkEntryRepository({
      registryPath,
      io: {
        readText: (path) => orMissing(readFile(path, 'utf8'), null),
        exists,
        // The lock port refused a missing folder before this: never mkdir.
        mkdirParent: guard,
        tempPath: (path) =>
          join(dirname(path), `.work-entries-${randomUUID()}.tmp`),
        async writeFile(path, data) {
          await guard(path);
          await writeFile(path, data, 'utf8');
        },
        rename: (source, target, renameOptions) =>
          options.rename(source, target, renameOptions),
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
          // As main: a refused Bot store refuses at its first write.
          return work(() => {
            throw error;
          });
        }
        // Under the lock, before the reconcile and again at the write: a
        // deletion that retired or unindexed it since refuses.
        const assertLive = async (): Promise<void> => {
          const live = await liveness(workspaceId);
          if (live === null)
            throw new WorkEntryWorkspaceRefusedError(
              'workspaceUnavailable',
              new Error(`The workspace index cannot list ${workspaceId}`),
            );
          if (!live) throw workEntryProjectDeletedError(workspaceId);
        };
        return fencedLock(workspaceId, async (prepare) => {
          // A Bot with no folder keeps its no-op answer: Cowork only here.
          if (!isBotProjectId(workspaceId)) await assertLive();
          return work(async (createParent) => {
            await prepare(createParent);
            await assertLive();
          });
        });
      },
    });
  const unserved = (): never => {
    throw new Error('Not served by core-daemon');
  };
  const host: WorkEntryLifecycleHost = {
    // Main's `assertWorkEntryWorkspace`: a Bot project or a Cowork manifest.
    async resolveWorkspace(workspaceId) {
      if (isBotProjectId(workspaceId)) return workspaceId;
      const read = await options.readManifest(workspaceId);
      if (!read.document)
        throw new WorkEntryWorkspaceRefusedError(
          'workspaceUnavailable',
          new Error(`Cowork project ${workspaceId} is not registered`),
        );
      if (read.document.type !== 'cowork')
        throw new WorkEntryWorkspaceRefusedError(
          'notWorkEntryWorkspace',
          new Error(`Project ${workspaceId} is not a cowork project`),
        );
      return workspaceId;
    },
    reorder: (workspaceId, entryIds, reorderOptions) =>
      repository.reorderWithRevision(workspaceId, entryIds, reorderOptions),
    assertWritableScope: unserved,
    delete: unserved,
    update: unserved,
    isRetired: async (workspaceId) => (await liveness(workspaceId)) === false,
    // Electron main signals its list after the daemon answers.
    onListChanged: () => undefined,
  };
  const { 'core.workEntry.reorder': reorder } =
    createWorkEntryLifecycleHandlers(host);
  return {
    handlers: {
      'core.workEntry.reorder': reorder,
      // One W5 registration and replay table for every patch, including pins.
      'core.workEntry.update': createWorkEntryFullUpdateHandler({
        repository,
        assertWriteAdmitted,
        resolveWorkspace: (workspaceId) => host.resolveWorkspace(workspaceId),
        isRetired: (workspaceId) => host.isRetired(workspaceId),
      }),
      // A missing registry lists empty; an unreadable one refuses.
      async 'core.workEntry.list'({ workspaceId }) {
        const read = await host
          .resolveWorkspace(workspaceId)
          .then(() => repository.readWithRevision(workspaceId))
          .catch(listRefusal);
        return {
          entries: read.file.entries.map((row) => ({ ...row })),
          ...(read.file.firstTaskCommitted === true && {
            firstTaskCommitted: true as const,
          }),
          revision: read.revision,
        };
      },
    },
    async touchAll(workspaceId, touchedAt, options) {
      const timestamp = Date.parse(touchedAt);
      if (!Number.isFinite(timestamp))
        throw new Error('Invalid work entry lastTouchedAt');
      const normalized = new Date(timestamp).toISOString();
      await repository.transact(workspaceId, async (tx) => {
        options?.assertCanCommit?.();
        const file = await tx.read();
        options?.assertCanCommit?.();
        await tx.write(
          {
            ...file,
            entries: file.entries.map((entry) => ({
              ...entry,
              lastTouchedAt: normalized,
            })),
          },
          options?.assertCanCommit
            ? { assertCanCommit: options.assertCanCommit }
            : undefined,
        );
      });
    },
    readEntries: (workspaceId, signal) =>
      streamWorkEntriesForSidebarGroups(registryPath(workspaceId), signal),
    removeIfUnstarted: (workspaceId, entryId, createdAt, removeOptions) =>
      repository.removeIfUnstarted(workspaceId, entryId, createdAt, {
        isEmpty: removeOptions.isEmpty,
      }),
  };
}
