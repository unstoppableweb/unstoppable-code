import { readFile, stat } from 'node:fs/promises';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import { worktreeSavedReferencesOfRow } from '../w5/worktree-storage-keys';
import type {
  ArchivedContainerManifest,
  LedgerHostWorkEntryRow,
  LedgerHostWorktreeRow,
} from './host-ports';
import {
  getArchivedContainerDir,
  getArchivedContainerManifestPath,
  getWorkspaceIndexRepository,
  getWorkspaceWorkEntriesFilePath,
  isArchivedContainerManifest,
  parseWorkEntriesFile,
  readWorkspaceWorktreesUnlocked,
} from './host-ports';
import type {
  LedgerArchivedContainerRead,
  LedgerArchivedContainerRecord,
  LedgerContainerRegistryKind,
  LedgerContainerRegistryRead,
  LedgerLifecyclePersistence,
} from './lifecycle';

const UNREADABLE_REGISTRY: LedgerContainerRegistryRead = {
  status: 'unreadable',
};
const UNREADABLE_ARCHIVE: LedgerArchivedContainerRead = {
  status: 'unreadable',
};

export type LedgerPersistenceRawFileRead =
  | { readonly state: 'present'; readonly raw: string }
  | { readonly state: 'absent' }
  | { readonly state: 'unreadable' };

export interface LedgerLifecyclePersistenceSources {
  readonly readWorkspaceIndex: () => Promise<{
    readonly entries: readonly {
      readonly id: string;
      readonly type: WorkspaceType;
    }[];
    readonly authority: string;
  }>;
  readonly readWorktreesUnlocked: (workspaceId: string) => Promise<{
    readonly worktrees: readonly LedgerHostWorktreeRow[];
    readonly authority: string;
  }>;
  readonly readWorkEntriesRaw: (
    parentId: string,
  ) => Promise<LedgerPersistenceRawFileRead>;
  readonly parseWorkEntriesFile: (raw: string) => {
    readonly entries: readonly LedgerHostWorkEntryRow[];
  };
  readonly readArchivedContainerManifestRaw: (
    parentId: string,
    containerId: string,
  ) => Promise<LedgerPersistenceRawFileRead>;
  readonly isArchivedContainerManifest: (
    value: unknown,
  ) => value is ArchivedContainerManifest;
}

function isMissingPath(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function registryRead<T extends { readonly createdAt: string }>(
  rows: readonly T[],
  idOfRow: (row: T) => string,
  savedReferencesOfRow: (row: T) => readonly string[],
): LedgerContainerRegistryRead {
  const createdAtById = new Map<string, string>();
  const idBySavedReference = new Map<string, string>();
  for (const row of rows) {
    for (const savedReference of savedReferencesOfRow(row)) {
      if (createdAtById.has(savedReference)) return UNREADABLE_REGISTRY;
      createdAtById.set(savedReference, row.createdAt);
      idBySavedReference.set(savedReference, idOfRow(row));
    }
  }
  return {
    status: 'ok',
    createdAtById,
    idBySavedReference,
    rows: rows.map((row) => ({ id: idOfRow(row), createdAt: row.createdAt })),
  };
}

function toArchivedContainerRecord(
  manifest: ArchivedContainerManifest,
): LedgerArchivedContainerRecord {
  const restoredTo = manifest.restoredTo;
  return {
    kind: manifest.kind,
    id: manifest.id,
    projectId: manifest.projectId,
    createdAt: manifest.createdAt,
    restoredTo:
      restoredTo === undefined
        ? null
        : {
            kind: restoredTo.kind,
            id: restoredTo.id,
            createdAt: restoredTo.createdAt ?? null,
          },
  };
}

export function createLedgerLifecyclePersistence(
  sources: LedgerLifecyclePersistenceSources,
): LedgerLifecyclePersistence {
  const readWorkspaceIndex = async (): Promise<ReadonlyMap<
    string,
    WorkspaceType
  > | null> => {
    const { entries, authority } = await sources.readWorkspaceIndex();
    if (authority !== 'ok') return null;
    const workspaces = new Map<string, WorkspaceType>();
    for (const entry of entries) {
      const known = workspaces.get(entry.id);
      if (!entry.id || (known !== undefined && known !== entry.type)) {
        return null;
      }
      workspaces.set(entry.id, entry.type);
    }
    return workspaces;
  };

  const readWorktreeRegistry = async (
    workspaceId: string,
  ): Promise<LedgerContainerRegistryRead> => {
    const { worktrees, authority } =
      await sources.readWorktreesUnlocked(workspaceId);
    if (authority === 'absent') return { status: 'absent' };
    return authority === 'ok'
      ? registryRead(worktrees, (row) => row.uuid, worktreeSavedReferencesOfRow)
      : UNREADABLE_REGISTRY;
  };

  const readContainerRegistry = async (
    registry: LedgerContainerRegistryKind,
    parentId: string,
  ): Promise<LedgerContainerRegistryRead> => {
    if (registry === 'worktrees') return readWorktreeRegistry(parentId);
    const read = await sources.readWorkEntriesRaw(parentId);
    if (read.state === 'absent') return { status: 'absent' };
    if (read.state !== 'present') return UNREADABLE_REGISTRY;
    let rows: readonly { readonly id: string; readonly createdAt: string }[];
    try {
      rows = sources.parseWorkEntriesFile(read.raw).entries;
    } catch {
      return UNREADABLE_REGISTRY;
    }
    return registryRead(
      rows,
      (row) => row.id,
      (row) => [row.id],
    );
  };

  const readArchivedContainer = async (
    parentId: string,
    containerId: string,
  ): Promise<LedgerArchivedContainerRead> => {
    const read = await sources.readArchivedContainerManifestRaw(
      parentId,
      containerId,
    );
    if (read.state === 'absent') return { status: 'absent' };
    if (read.state !== 'present') return UNREADABLE_ARCHIVE;
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.raw);
    } catch {
      return UNREADABLE_ARCHIVE;
    }
    if (
      !sources.isArchivedContainerManifest(parsed) ||
      parsed.id !== containerId ||
      parsed.projectId !== parentId
    ) {
      return UNREADABLE_ARCHIVE;
    }
    return { status: 'ok', record: toArchivedContainerRecord(parsed) };
  };

  return {
    readWorkspaceIndex,
    readContainerRegistry,
    readArchivedContainer,
  };
}

export const DESKTOP_LEDGER_LIFECYCLE_PERSISTENCE: LedgerLifecyclePersistence =
  createLedgerLifecyclePersistence({
    readWorkspaceIndex: () => getWorkspaceIndexRepository().read(),
    readWorktreesUnlocked: (workspaceId) =>
      readWorkspaceWorktreesUnlocked(workspaceId),
    readWorkEntriesRaw: async (parentId) => {
      try {
        return {
          state: 'present',
          raw: await readFile(
            getWorkspaceWorkEntriesFilePath(parentId),
            'utf8',
          ),
        };
      } catch (error) {
        return isMissingPath(error)
          ? { state: 'absent' }
          : { state: 'unreadable' };
      }
    },
    parseWorkEntriesFile: (raw) => parseWorkEntriesFile(raw),
    readArchivedContainerManifestRaw: async (parentId, containerId) => {
      try {
        const info = await stat(getArchivedContainerDir(parentId, containerId));
        if (!info.isDirectory()) return { state: 'unreadable' };
      } catch (error) {
        return isMissingPath(error)
          ? { state: 'absent' }
          : { state: 'unreadable' };
      }
      try {
        return {
          state: 'present',
          raw: await readFile(
            getArchivedContainerManifestPath(parentId, containerId),
            'utf8',
          ),
        };
      } catch {
        return { state: 'unreadable' };
      }
    },
    isArchivedContainerManifest: (value): value is ArchivedContainerManifest =>
      isArchivedContainerManifest(value),
  });

export type LedgerLifecycleRead =
  | { readonly read: 'workspaceIndex' }
  | {
      readonly read: 'containerRegistry';
      readonly registry: LedgerContainerRegistryKind;
      readonly parentId: string;
    }
  | {
      readonly read: 'archivedContainer';
      readonly parentId: string;
      readonly containerId: string;
    };

export async function answerLedgerLifecycleRead(
  request: LedgerLifecycleRead,
  persistence: LedgerLifecyclePersistence = DESKTOP_LEDGER_LIFECYCLE_PERSISTENCE,
): Promise<unknown> {
  switch (request.read) {
    case 'workspaceIndex': {
      const index = await persistence.readWorkspaceIndex();
      return index === null ? null : [...index];
    }
    case 'containerRegistry': {
      const read = await persistence.readContainerRegistry(
        request.registry,
        request.parentId,
      );
      return read.status === 'ok'
        ? {
            status: 'ok',
            createdAtById: [...read.createdAtById],
            idBySavedReference: [...read.idBySavedReference],
            rows: read.rows,
          }
        : read;
    }
    case 'archivedContainer':
      return persistence.readArchivedContainer(
        request.parentId,
        request.containerId,
      );
  }
}

const pairs = (value: unknown): [string, string][] =>
  Array.isArray(value) ? (value as [string, string][]) : [];

export function ledgerLifecyclePersistenceReadBack(
  ask: (request: LedgerLifecycleRead) => Promise<unknown>,
): LedgerLifecyclePersistence {
  return {
    readWorkspaceIndex: async () => {
      const index = await ask({ read: 'workspaceIndex' }).catch(() => null);
      return Array.isArray(index)
        ? new Map(index as [string, WorkspaceType][])
        : null;
    },
    readContainerRegistry: async (registry, parentId) => {
      const read = await ask({ read: 'containerRegistry', registry, parentId })
        .then((value) => value as Record<string, unknown> | null)
        .catch(() => null);
      if (read?.status === 'absent') return { status: 'absent' };
      if (read?.status !== 'ok' || !Array.isArray(read.rows))
        return UNREADABLE_REGISTRY;
      return {
        status: 'ok',
        createdAtById: new Map(pairs(read.createdAtById)),
        idBySavedReference: new Map(pairs(read.idBySavedReference)),
        rows: read.rows as { id: string; createdAt: string }[],
      };
    },
    readArchivedContainer: async (parentId, containerId) => {
      const read = await ask({
        read: 'archivedContainer',
        parentId,
        containerId,
      })
        .then((value) => value as LedgerArchivedContainerRead | null)
        .catch(() => null);
      if (read?.status === 'absent') return { status: 'absent' };
      return read?.status === 'ok' &&
        read.record?.id === containerId &&
        read.record.projectId === parentId
        ? read
        : UNREADABLE_ARCHIVE;
    },
  };
}
