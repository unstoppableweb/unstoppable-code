'use client';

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
  readonly changedFiles: Readonly<
    Record<string, RemoteControlChangedFilesEntity>
  >;
  readonly refreshWorktreeChanges: (
    worktreeLocalId: string,
    chatLocalId?: string,
  ) => Promise<void>;
  readonly refreshAfterTurn: (chatLocalId: string) => void;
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
  readonly enabled: boolean;
  readonly readShell: () => RemoteControlSessionShellState | null;
  readonly fetchChanges?: typeof fetchCloudGitChanges;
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
  const requestedRef = useRef(new Set<string>());
  const readShellRef = useRef(readShell);
  const fetchChangesRef = useRef(fetchChanges);
  const webCoreGitRef = useRef(webCoreGit);
  useEffect(() => {
    readShellRef.current = readShell;
    webCoreGitRef.current = webCoreGit;
  }, [readShell, webCoreGit]);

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
