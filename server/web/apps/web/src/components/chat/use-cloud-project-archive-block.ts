'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { readCloudWorktreeErrorDetails } from '@/lib/cloud/cloud-worktree-contracts';
import { CLOUD_WORKTREE_ERROR_COPY } from '@/lib/cloud/cloud-worktree-errors';
import { cloudWorktreeLocalId } from '@/lib/cloud-client/cloud-snapshot';
import type {
  RemoteControlSessionShellState,
  RemoteControlWorktreeEntity,
} from '@/components/remote-control/remote-control-types';
import { CloudRequestError } from './cloud-request-error';
import {
  CloudWorktreeActionError,
  failureMessage,
} from './cloud-worktree-lifecycle-requests';

type RemovalMode = 'archive' | 'delete';

export interface CloudProjectArchiveBlock {
  readonly workspaceLocalId: string;
  readonly mode: RemovalMode;
  readonly worktrees: readonly {
    readonly worktreeLocalId: string;
    readonly label: string;
  }[];
  readonly unlistedCount: number;
  readonly busy: boolean;
  readonly error: string | null;
}

export interface CloudProjectArchiveBlockState {
  readonly projectArchiveBlock: CloudProjectArchiveBlock | null;
  readonly noteProjectArchiveRefusal: (
    workspaceLocalId: string,
    mode: RemovalMode,
    error: unknown,
    shownRows: readonly RemoteControlWorktreeEntity[],
  ) => Error | null;
  readonly archiveProjectWorktree: (worktreeLocalId: string) => Promise<void>;
  readonly retryProjectArchive: () => Promise<void>;
  readonly dismissProjectArchiveBlock: () => void;
}

export function useCloudProjectArchiveBlock(deps: {
  readonly enabled: boolean;
  readonly accountKey: string | undefined;
  readonly shellState: RemoteControlSessionShellState | null;
  readonly archiveRepositoryWorktree: (
    worktreeLocalId: string,
    mode: RemovalMode,
  ) => Promise<void>;
  readonly archiveProject: (
    workspaceLocalId: string,
    mode: RemovalMode,
  ) => Promise<void>;
}): CloudProjectArchiveBlockState {
  const {
    enabled,
    accountKey,
    shellState,
    archiveRepositoryWorktree,
    archiveProject,
  } = deps;
  const [projectBlock, setProjectBlock] =
    useState<CloudProjectArchiveBlock | null>(null);
  const projectBlockRef = useRef<CloudProjectArchiveBlock | null>(null);

  useEffect(
    () => (): void => {
      projectBlockRef.current = null;
      setProjectBlock(null);
    },
    [enabled, accountKey],
  );

  const updateProjectBlock = useCallback(
    (
      update: (
        current: CloudProjectArchiveBlock | null,
      ) => CloudProjectArchiveBlock | null,
    ): void => {
      const next = update(projectBlockRef.current);
      projectBlockRef.current = next;
      setProjectBlock(next);
    },
    [],
  );

  const noteProjectArchiveRefusal = useCallback(
    (
      workspaceLocalId: string,
      mode: RemovalMode,
      error: unknown,
      shownRows: readonly RemoteControlWorktreeEntity[],
    ): Error | null => {
      if (
        !(error instanceof CloudRequestError) ||
        error.code !== 'cloud-worktree-archive-pending'
      ) {
        return null;
      }
      const ids =
        readCloudWorktreeErrorDetails(error.details)?.worktreeIds ?? [];
      const worktrees = ids.flatMap((id) => {
        const row = shownRows.find(
          (candidate) =>
            candidate.localId === cloudWorktreeLocalId(id) &&
            candidate.workspaceLocalId === workspaceLocalId,
        );
        return row === undefined || row.hidden === true
          ? []
          : [
              {
                worktreeLocalId: row.localId,
                label: row.label?.trim() || row.branch,
              },
            ];
      });
      updateProjectBlock(() => ({
        workspaceLocalId,
        mode,
        worktrees,
        unlistedCount: ids.length - worktrees.length,
        busy: false,
        error: null,
      }));
      return new CloudWorktreeActionError(
        CLOUD_WORKTREE_ERROR_COPY['cloud-worktree-archive-pending'],
      );
    },
    [updateProjectBlock],
  );

  const archiveProjectWorktree = useCallback(
    async (worktreeLocalId: string): Promise<void> => {
      updateProjectBlock((current) =>
        current === null ? null : { ...current, busy: true, error: null },
      );
      let failure: string | null = null;
      try {
        await archiveRepositoryWorktree(worktreeLocalId, 'archive');
      } catch (error) {
        failure = failureMessage(error);
      }
      updateProjectBlock((current) =>
        current === null ? null : { ...current, busy: false, error: failure },
      );
    },
    [archiveRepositoryWorktree, updateProjectBlock],
  );

  const retryProjectArchive = useCallback(async (): Promise<void> => {
    const block = projectBlockRef.current;
    if (block === null) return;
    updateProjectBlock((current) =>
      current === null ? null : { ...current, busy: true, error: null },
    );
    try {
      await archiveProject(block.workspaceLocalId, block.mode);
      updateProjectBlock(() => null);
    } catch (error) {
      updateProjectBlock((current) =>
        current === null || !current.busy
          ? current
          : { ...current, busy: false, error: failureMessage(error) },
      );
    }
  }, [archiveProject, updateProjectBlock]);

  const dismissProjectArchiveBlock = useCallback((): void => {
    updateProjectBlock(() => null);
  }, [updateProjectBlock]);

  const projectArchiveBlock = useMemo((): CloudProjectArchiveBlock | null => {
    if (projectBlock === null) return null;
    const shown = new Set(
      (shellState?.worktrees ?? [])
        .filter((row) => row.hidden !== true)
        .map((row) => row.localId),
    );
    const worktrees = projectBlock.worktrees.filter((row) =>
      shown.has(row.worktreeLocalId),
    );
    return worktrees.length === projectBlock.worktrees.length
      ? projectBlock
      : { ...projectBlock, worktrees };
  }, [projectBlock, shellState]);

  return {
    projectArchiveBlock,
    noteProjectArchiveRefusal,
    archiveProjectWorktree,
    retryProjectArchive,
    dismissProjectArchiveBlock,
  };
}
