import { readFile, stat } from 'node:fs/promises';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import { worktreeSavedReferencesOfRow } from '../w5/worktree-storage-keys';
import {
  getArchivedContainerDir,
  getArchivedContainerManifestPath,
  getWorkspaceIndexRepository,
  getWorkspaceWorkEntriesFilePath,
  isArchivedContainerManifest,
  parseWorkEntriesFile,
  readWorkspaceWorktreesUnlocked,
  type ArchivedContainerManifest,
} from './host-ports';
import type {
  LedgerArchivedContainerRead,
  LedgerArchivedContainerRecord,
  LedgerContainerRegistryKind,
  LedgerContainerRegistryRead,
  LedgerLifecyclePersistence,
} from './lifecycle';

/*
 * The Ledger lifecycle's strict readers of the persistence that owns
 * containers (CAN-9905 LG-3b). They run where that persistence is written:
 * Electron main, which answers core-daemon's lifecycle read-backs with them
 * until L6 moves the W5 stores. Imports no Ledger engine module.
 */

const UNREADABLE_REGISTRY: LedgerContainerRegistryRead = {
  status: 'unreadable',
};
const UNREADABLE_ARCHIVE: LedgerArchivedContainerRead = {
  status: 'unreadable',
};

function isMissingPath(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * The index through its W5 repository, without its lock (CAN-5478). Only an
 * `ok` read whose every entry has an id and one type is a proof.
 */
async function readDesktopWorkspaceIndex(): Promise<ReadonlyMap<
  string,
  WorkspaceType
> | null> {
  const { entries, authority } = await getWorkspaceIndexRepository().read();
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
      // Two rows claiming one saved reference leave its incarnation ambiguous.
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

/**
 * Every row of the list, tombstoned ones included, through its W5
 * repository and without its lock: a lifecycle task inherits its
 * participant's lock context. A row the list could not read leaves it
 * unproven.
 */
async function readDesktopWorktreeRegistry(
  workspaceId: string,
): Promise<LedgerContainerRegistryRead> {
  const { worktrees, authority } =
    await readWorkspaceWorktreesUnlocked(workspaceId);
  if (authority === 'absent') return { status: 'absent' };
  return authority === 'ok'
    ? registryRead(worktrees, (row) => row.uuid, worktreeSavedReferencesOfRow)
    : UNREADABLE_REGISTRY;
}

async function readDesktopContainerRegistry(
  registry: LedgerContainerRegistryKind,
  parentId: string,
): Promise<LedgerContainerRegistryRead> {
  if (registry === 'worktrees') return readDesktopWorktreeRegistry(parentId);
  let raw: string;
  try {
    raw = await readFile(getWorkspaceWorkEntriesFilePath(parentId), 'utf8');
  } catch (error) {
    return isMissingPath(error) ? { status: 'absent' } : UNREADABLE_REGISTRY;
  }
  let rows: readonly { readonly id: string; readonly createdAt: string }[];
  try {
    rows = parseWorkEntriesFile(raw).entries;
  } catch {
    return UNREADABLE_REGISTRY;
  }
  return registryRead(
    rows,
    (row) => row.id,
    (row) => [row.id],
  );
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

async function readDesktopArchivedContainer(
  parentId: string,
  containerId: string,
): Promise<LedgerArchivedContainerRead> {
  try {
    const info = await stat(getArchivedContainerDir(parentId, containerId));
    if (!info.isDirectory()) return UNREADABLE_ARCHIVE;
  } catch (error) {
    return isMissingPath(error) ? { status: 'absent' } : UNREADABLE_ARCHIVE;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readFile(
        getArchivedContainerManifestPath(parentId, containerId),
        'utf8',
      ),
    );
  } catch {
    // A directory without a readable manifest: a capture or purge in
    // progress, or damage. Either way it proves nothing.
    return UNREADABLE_ARCHIVE;
  }
  if (
    !isArchivedContainerManifest(parsed) ||
    parsed.id !== containerId ||
    parsed.projectId !== parentId
  ) {
    return UNREADABLE_ARCHIVE;
  }
  return { status: 'ok', record: toArchivedContainerRecord(parsed) };
}

/**
 * Strict readers of `workspaces/index.json`, `worktrees.json`,
 * `work-entries.json` (the App Advisor's under `app-workspaces/app-advisor/`)
 * and archived-container manifests.
 */
export const DESKTOP_LEDGER_LIFECYCLE_PERSISTENCE: LedgerLifecyclePersistence =
  {
    readWorkspaceIndex: readDesktopWorkspaceIndex,
    readContainerRegistry: readDesktopContainerRegistry,
    readArchivedContainer: readDesktopArchivedContainer,
  };

/** One strict read the daemon's lifecycle asks of the persistence's writer. */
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

/** Answers a read with the readers above, maps as entry lists (JSON). */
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

/**
 * The lifecycle's persistence read back from its writer. A read that fails
 * or cannot be decoded proves nothing: unreadable, or a null index.
 */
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
      // Only a record of the container asked about proves anything.
      return read?.status === 'ok' &&
        read.record?.id === containerId &&
        read.record.projectId === parentId
        ? read
        : UNREADABLE_ARCHIVE;
    },
  };
}
