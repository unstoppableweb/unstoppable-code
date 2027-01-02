import { join } from 'node:path';
import {
  memoryDocumentIdentity,
  type MemoryConflictReason,
} from '@canopy/protocol/memory-sync';
import { recordMemoryEdit, withMemoryWriteLock } from '../edit-coordination';
import {
  readMemoryFile,
  replaceMemoryFileIfUnchanged,
  sameMemoryFileContent,
  type MemoryFileContent,
} from '@canopy/memory-store/memory-files';
import {
  readMemoryConflictSide,
  type MemoryConflictSide,
} from './conflict-notes';
import { readMemorySyncState, writeMemorySyncState } from './replica-files';
import { removeMemoryFile } from './replica-writer';

export interface MemoryReplicaConflictView {
  path: string;
  detectedAt: string;
  reason: MemoryConflictReason;
  merged: boolean;
  cloud: MemoryConflictSide;
  mine: MemoryConflictSide;
}

function sameDocument(left: string, right: string): boolean {
  return memoryDocumentIdentity(left) === memoryDocumentIdentity(right);
}

function latestConflict<Entry extends { path: string }>(
  conflicts: readonly Entry[],
  path: string,
): Entry | undefined {
  return [...conflicts]
    .reverse()
    .find((entry) => sameDocument(entry.path, path));
}

export async function readReplicaConflict(
  scopeDir: string,
  path: string,
): Promise<MemoryReplicaConflictView | null> {
  const state = await readMemorySyncState(scopeDir);
  if (state === undefined || state === null) return null;
  const conflict = latestConflict(state.conflicts, path);
  if (conflict === undefined) return null;
  return {
    path: conflict.path,
    detectedAt: conflict.detectedAt,
    reason: conflict.reason,
    merged: conflict.autoNotesQueued === true,
    cloud: await readMemoryConflictSide(
      join(scopeDir, conflict.path),
      scopeDir,
    ),
    mine:
      conflict.oursDeleted === true
        ? { kind: 'deleted' }
        : await readMemoryConflictSide(
            join(scopeDir, conflict.oursFile),
            scopeDir,
          ),
  };
}

export type MemoryReplicaConflictSettlement =
  | 'settled'
  | 'not_found'
  | 'changed';

export function settleReplicaConflict(
  scopeDir: string,
  path: string,
  action: 'restore' | 'dismiss',
  assertKept: () => void,
): Promise<MemoryReplicaConflictSettlement> {
  return withMemoryWriteLock(scopeDir, async () => {
    assertKept();
    const state = await readMemorySyncState(scopeDir);
    if (state === undefined || state === null) return 'not_found';
    const conflict = latestConflict(state.conflicts, path);
    if (conflict === undefined) return 'not_found';
    if (action === 'restore') {
      const live = join(scopeDir, conflict.path);
      const deleted = conflict.oursDeleted === true;
      const mine: MemoryFileContent | null = deleted
        ? null
        : await readMemoryFile(join(scopeDir, conflict.oursFile), scopeDir);
      if (!deleted && mine === null) return 'not_found';
      const current = await readMemoryFile(live, scopeDir);
      const unchanged = async (): Promise<boolean> =>
        sameMemoryFileContent(await readMemoryFile(live, scopeDir), current);
      await recordMemoryEdit(scopeDir);
      const written =
        mine === null
          ? current === null ||
            (await removeMemoryFile(scopeDir, live, unchanged))
          : await replaceMemoryFileIfUnchanged(
              scopeDir,
              live,
              mine.bytes,
              unchanged,
            );
      if (!written) return 'changed';
    }
    state.conflicts = state.conflicts.filter(
      (entry) => !sameDocument(entry.path, path),
    );
    await writeMemorySyncState(scopeDir, state);
    return 'settled';
  });
}
