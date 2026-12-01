'use client';

// ---------------------------------------------------------------------------
// A project archive (or delete) the server refused while worktrees in it are
// still live (REG-3022 C1/C7): `cloud-worktree-archive-pending` names them.
// The project notice lists the ones the sidebar showed, counts the rest, and
// leads to each one's archive and to the project's archive again. Used by
// `useCloudWorktreeLifecycle`.
// ---------------------------------------------------------------------------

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

/** A project archive refused while some of its worktrees are still live. */
export interface CloudProjectArchiveBlock {
  readonly workspaceLocalId: string;
  readonly mode: RemovalMode;
  /** The worktrees the sidebar shows, by its label for each. */
  readonly worktrees: readonly {
    readonly worktreeLocalId: string;
    readonly label: string;
  }[];
  /** Worktrees the refusal named that the sidebar does not show. */
  readonly unlistedCount: number;
  readonly busy: boolean;
  readonly error: string | null;
}

export interface CloudProjectArchiveBlockState {
  readonly projectArchiveBlock: CloudProjectArchiveBlock | null;
  /**
   * A project archive's refusal: when it waits on worktrees, the project
   * notice lists them and the error to throw reads in product copy.
   */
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
  /** The project archive the notice tries again. */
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

  // The block belongs to one account on one page.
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
      // Only what the sidebar showed when the archive started is named (the
      // archive took the rows off screen until its refusal brings them
      // back); the rest (hidden, or not on this page) is counted.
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
      // A refusal that still waits on worktrees has already replaced the
      // block; anything else is said under it.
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

  // The project notice names only rows the sidebar still shows: one archived
  // from it leaves the list.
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
