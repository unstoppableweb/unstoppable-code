import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import { worktreeStorageKeyOfRow } from '../w5/worktree-storage-keys';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { ArchivedContainerManifest } from './host-ports';
import type { LedgerContainerIncarnation } from './lifecycle';

interface LedgerContainerRow {
  readonly id: string;
  readonly createdAt: string;
}

interface LedgerWorktreeRow {
  readonly uuid: string;
  readonly storageKey?: string;
  readonly createdAt: string;
}

const SAFE_CONTAINER_ID = /^[a-z0-9][a-z0-9-]*$/;

export function isSafeLedgerContainerId(id: string): boolean {
  return SAFE_CONTAINER_ID.test(id);
}

export function ledgerWorkEntryContainer(
  workspaceId: string,
  entryId: string,
): LedgerContainer {
  return workspaceId === APP_ADVISOR_PROJECT_ID
    ? {
        kind: 'advisor_entry',
        appWorkspaceId: APP_ADVISOR_PROJECT_ID,
        entryId,
      }
    : { kind: 'cowork_entry', workspaceId, entryId };
}

export function workEntryLedgerIncarnation(
  workspaceId: string,
  entry: LedgerContainerRow,
): LedgerContainerIncarnation {
  return {
    container: ledgerWorkEntryContainer(workspaceId, entry.id),
    containerCreatedAt: entry.createdAt,
  };
}

export function worktreeLedgerIncarnation(
  workspaceId: string,
  worktree: LedgerWorktreeRow,
): LedgerContainerIncarnation {
  return {
    container: {
      kind: 'code_worktree',
      workspaceId,
      worktreeId: worktreeStorageKeyOfRow(worktree),
    },
    containerCreatedAt: worktree.createdAt,
  };
}

export function archivedLedgerIncarnation(
  manifest: ArchivedContainerManifest,
): LedgerContainerIncarnation {
  if (manifest.kind !== 'worktree')
    return workEntryLedgerIncarnation(manifest.projectId, manifest);
  const original = manifest.originalWorktree;
  return {
    container: {
      kind: 'code_worktree',
      workspaceId: manifest.projectId,
      worktreeId: original ? worktreeStorageKeyOfRow(original) : manifest.id,
    },
    containerCreatedAt: manifest.createdAt,
  };
}

export function restoredLedgerIncarnation(
  manifest: ArchivedContainerManifest,
  restored: LedgerContainerRow,
): LedgerContainerIncarnation {
  return manifest.kind === 'worktree'
    ? worktreeLedgerIncarnation(manifest.projectId, {
        uuid: restored.id,
        createdAt: restored.createdAt,
      })
    : workEntryLedgerIncarnation(manifest.projectId, restored);
}

export function ledgerRestoreMappingOf(manifest: ArchivedContainerManifest): {
  readonly archived: LedgerContainerIncarnation;
  readonly restored: LedgerContainerIncarnation;
} | null {
  const restoredTo = manifest.restoredTo;
  if (restoredTo?.createdAt === undefined) return null;
  return {
    archived: archivedLedgerIncarnation(manifest),
    restored: restoredLedgerIncarnation(manifest, {
      id: restoredTo.id,
      createdAt: restoredTo.createdAt,
    }),
  };
}

export function ledgerIncarnationRetiredByPurge(
  manifest: ArchivedContainerManifest,
): LedgerContainerIncarnation | null {
  return manifest.restoredTo ? null : archivedLedgerIncarnation(manifest);
}
