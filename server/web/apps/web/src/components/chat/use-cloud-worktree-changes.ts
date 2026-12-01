'use client';

// ---------------------------------------------------------------------------
// The Changed files lists of cloud repository worktrees (REG-3024).
//
// Owns `changedFiles` for the cloud shell state and the three refresh
// triggers: the activity panel opening (the `diff` state request), a turn
// completing in a worktree whose changes were loaded, and a push (REG-3025
// calls `refreshWorktreeChanges`). Reads go through the worktree's chat
// session and never wake the sandbox; overlapping refreshes are ordered by
// the loader, so a stale answer never replaces a newer one. With a web core
// target (CAN-6093) they are `worker.git.diff.get` on its connection.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState } from 'react';
import type { RemoteControlChangedFiles } from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlChangedFilesEntity,
  RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import {
  cloudExternalIdOf,
  isCloudRepositoryWorktree,
} from '@/lib/cloud-client/cloud-snapshot';
import {
  createCloudWorktreeChangesLoader,
  type CloudWorktreeChangesLoader,
} from '@/lib/cloud-client/cloud-worktree-changes-loader';
import {
  fetchCloudGitChanges,
  type CloudGitWebCoreTarget,
} from '@/lib/cloud-client/cloud-worktree-git';

export interface CloudWorktreeChanges {
  /** Published lists keyed by worktree local id, as shell entities. */
  readonly changedFiles: Readonly<
    Record<string, RemoteControlChangedFilesEntity>
  >;
  /**
   * Re-read a repository worktree's lists, through `chatLocalId` when it is
   * one of the worktree's chats, else through its newest chat. A Cowork task,
   * a chat-less worktree or a disabled reader reads nothing.
   */
  readonly refreshWorktreeChanges: (
    worktreeLocalId: string,
    chatLocalId?: string,
  ) => Promise<void>;
  /** A turn in this chat ended: refresh its worktree if it was loaded. */
  readonly refreshAfterTurn: (chatLocalId: string) => void;
  /**
   * Keep only these worktrees: the lists of any other are dropped and its
   * in-flight refreshes publish nothing (a removed or purged worktree).
   */
  readonly retainWorktrees: (worktreeLocalIds: readonly string[]) => void;
}

const NO_CHANGES: Readonly<Record<string, RemoteControlChangedFilesEntity>> =
  {};

export function useCloudWorktreeChanges({
  enabled,
  readShell,
  fetchChanges = fetchCloudGitChanges,
  webCoreGit,
}: {
  /** The Changed files reader is enabled (the Cloud Git gate is open). */
  readonly enabled: boolean;
  /** The current cloud shell state, read when a refresh starts. */
  readonly readShell: () => RemoteControlSessionShellState | null;
  readonly fetchChanges?: typeof fetchCloudGitChanges;
  /** The worktree on the web core, read when a refresh starts; null: the routes. */
  readonly webCoreGit?: (
    chatExternalId: string,
    worktreeLocalId: string,
  ) => CloudGitWebCoreTarget | null;
}): CloudWorktreeChanges {
  const [changedFiles, setChangedFiles] =
    useState<Readonly<Record<string, RemoteControlChangedFilesEntity>>>(
      NO_CHANGES,
    );
  const publishedRef = useRef(changedFiles);
  const loaderRef = useRef<CloudWorktreeChangesLoader | null>(null);
  // Worktrees whose lists were asked for, loaded or not. A request that could
  // not read yet (no chat) stays here so the worktree's next turn loads it.
  const requestedRef = useRef(new Set<string>());
  const readShellRef = useRef(readShell);
  const fetchChangesRef = useRef(fetchChanges);
  const webCoreGitRef = useRef(webCoreGit);
  useEffect(() => {
    readShellRef.current = readShell;
    webCoreGitRef.current = webCoreGit;
  }, [readShell, webCoreGit]);

  // The loader is created on first use, not in an effect: a child mounted
  // with this hook (the activity panel) asks for its lists from its own
  // effect, which runs before this component's effects.
  const loaderFor = useCallback((): CloudWorktreeChangesLoader => {
    if (loaderRef.current !== null) return loaderRef.current;
    const loader = createCloudWorktreeChangesLoader({
      fetchChanges: (...args) => fetchChangesRef.current(...args),
      webCore: (target) =>
        webCoreGitRef.current?.(target.chatId, target.worktreeLocalId) ?? null,
      read: (worktreeLocalId): RemoteControlChangedFiles | undefined => {
        const entity = publishedRef.current[worktreeLocalId];
        return entity === undefined
          ? undefined
          : {
              worktreeLocalId,
              uncommitted: entity.uncommitted,
              committed: entity.committed,
            };
      },
      publish: (worktreeLocalId, value: RemoteControlChangedFiles) => {
        publishedRef.current = {
          ...publishedRef.current,
          // The shell keys a changed-files entity by its worktree.
          [worktreeLocalId]: { ...value, localId: worktreeLocalId },
        };
        setChangedFiles(publishedRef.current);
      },
    });
    loaderRef.current = loader;
    return loader;
  }, []);

  useEffect(() => {
    fetchChangesRef.current = fetchChanges;
    return () => {
      // A new reader (or unmount) ends the old loader's in-flight reads.
      loaderRef.current?.dispose();
      loaderRef.current = null;
    };
  }, [fetchChanges]);

  const refreshWorktreeChanges = useCallback(
    async (worktreeLocalId: string, chatLocalId?: string): Promise<void> => {
      const shell = readShellRef.current();
      if (
        !enabled ||
        shell === null ||
        !isCloudRepositoryWorktree(shell, worktreeLocalId)
      ) {
        return;
      }
      requestedRef.current.add(worktreeLocalId);
      const loader = loaderFor();
      const workspaceLocalId = shell.worktrees.find(
        (row) => row.localId === worktreeLocalId,
      )?.workspaceLocalId;
      const chats = shell.chatSummaries.filter(
        (summary) => summary.worktreeLocalId === worktreeLocalId,
      );
      const chat =
        chats.find((summary) => summary.localId === chatLocalId) ??
        chats[chats.length - 1];
      if (workspaceLocalId === undefined || chat === undefined) return;
      await loader.refresh({
        workspaceLocalId,
        worktreeLocalId,
        chatId: cloudExternalIdOf(chat.chatId),
      });
    },
    [enabled, loaderFor],
  );

  const refreshAfterTurn = useCallback(
    (chatLocalId: string): void => {
      const worktreeLocalId = readShellRef
        .current()
        ?.chatSummaries.find(
          (summary) => summary.localId === chatLocalId,
        )?.worktreeLocalId;
      // Only a worktree whose lists were asked for: loaded, or asked for
      // before it had a chat to read through.
      if (
        worktreeLocalId === undefined ||
        !requestedRef.current.has(worktreeLocalId)
      ) {
        return;
      }
      void refreshWorktreeChanges(worktreeLocalId, chatLocalId);
    },
    [refreshWorktreeChanges],
  );

  const retainWorktrees = useCallback(
    (worktreeLocalIds: readonly string[]): void => {
      const keep = new Set(worktreeLocalIds);
      // Forget every removed worktree, published or still on its first
      // read, so an answer still in flight publishes nothing.
      for (const id of requestedRef.current) {
        if (keep.has(id)) continue;
        requestedRef.current.delete(id);
        loaderRef.current?.forget(id);
      }
      const dropped = Object.keys(publishedRef.current).filter(
        (id) => !keep.has(id),
      );
      if (dropped.length === 0) return;
      const next = { ...publishedRef.current };
      for (const id of dropped) {
        delete next[id];
        loaderRef.current?.forget(id);
      }
      publishedRef.current = next;
      setChangedFiles(next);
    },
    [],
  );

  return {
    changedFiles: enabled ? changedFiles : NO_CHANGES,
    refreshWorktreeChanges,
    refreshAfterTurn,
    retainWorktrees,
  };
}
