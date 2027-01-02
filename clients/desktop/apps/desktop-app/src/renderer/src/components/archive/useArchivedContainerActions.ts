import {
  archiveFailurePlace,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import { useCallback, useMemo, useRef, useState } from 'react';
import { navigateToRestoredContainerDestination } from '@/lib/archivedContainerNavigation';
import { getArchivedContainerDisplayName } from '@/lib/archivedContainerDisplay';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useBranchDisplayStore } from '@/stores/branchDisplayStore';
import { useGitHubStore } from '@/stores/githubStore';
import { offerRetainedArchiveDiscard } from './offerRetainedArchiveDiscard';

function itemSubject(workspaceId: string, containerId: string): string {
  const entry = useArchivedContainersStore
    .getState()
    .byWorkspace[workspaceId]?.find((item) => item.id === containerId);
  return entry
    ? `“${getArchivedContainerDisplayName(
        entry,
        useBranchDisplayStore.getState().getDisplayName,
      )}”`
    : 'this item';
}

export interface ArchivedContainerActions {
  changingState: boolean;
  restoring: boolean;
  deleting: boolean;
  setArchived: (archived: boolean) => Promise<void>;
  restore: () => Promise<void>;
  deletePermanently: () => Promise<void>;
}

export type ArchivedContainerChange = 'state' | 'restore' | 'delete';

export interface ArchivedContainerBatchActions {
  readonly busy: ReadonlyMap<string, ArchivedContainerChange>;
  readonly setArchived: (
    containerId: string,
    archived: boolean,
  ) => Promise<void>;
  readonly restore: (containerId: string) => Promise<void>;
  readonly deletePermanently: (containerId: string) => Promise<void>;
}

export function useArchivedContainerBatchActions(
  workspaceId: string,
): ArchivedContainerBatchActions {
  const setLocked = useArchivedContainersStore((state) => state.setLocked);
  const restoreContainer = useArchivedContainersStore((state) => state.restore);
  const deleteContainer = useArchivedContainersStore(
    (state) => state.deletePermanently,
  );
  const addToast = useGitHubStore((state) => state.addToast);
  const inFlight = useRef(new Map<string, ArchivedContainerChange>());
  const [busy, setBusy] = useState<
    ReadonlyMap<string, ArchivedContainerChange>
  >(() => new Map());

  const track = useCallback(
    async (
      containerId: string,
      change: ArchivedContainerChange,
      run: () => Promise<void>,
    ): Promise<void> => {
      if (inFlight.current.has(containerId)) return;
      inFlight.current.set(containerId, change);
      setBusy(new Map(inFlight.current));
      try {
        await run();
      } finally {
        inFlight.current.delete(containerId);
        setBusy(new Map(inFlight.current));
      }
    },
    [],
  );

  const setArchived = useCallback(
    (containerId: string, nextArchived: boolean): Promise<void> =>
      track(containerId, 'state', async () => {
        const result = await setLocked(workspaceId, containerId, nextArchived);
        if (result === null) {
          raiseActionFailure(archiveFailurePlace(workspaceId), {
            source: 'archive-change-state',
            message: nextArchived
              ? `Couldn't archive ${itemSubject(workspaceId, containerId)}.`
              : `Couldn't move ${itemSubject(workspaceId, containerId)} to deleted.`,
            retry: () => setArchived(containerId, nextArchived),
          });
        }
      }),
    [setLocked, track, workspaceId],
  );

  const restore = useCallback(
    (containerId: string): Promise<void> =>
      track(containerId, 'restore', async () => {
        const result = await restoreContainer(workspaceId, containerId);
        if (result === null) {
          raiseActionFailure(archiveFailurePlace(workspaceId), {
            source: 'archive-restore',
            message: `Couldn't restore ${itemSubject(workspaceId, containerId)}.`,
            retry: () => restore(containerId),
          });
          return;
        }
        if (result.warnings.length > 0) {
          addToast(result.warnings.join(' — '), 'warning', undefined, {
            category: result.kind === 'worktree' ? 'Worktree' : 'Chat',
          });
        }
        const stillPresent =
          useArchivedContainersStore
            .getState()
            .byWorkspace[workspaceId]?.some(
              (entry) => entry.id === containerId,
            ) ?? false;
        if (!stillPresent) {
          await navigateToRestoredContainerDestination(workspaceId, result);
        }
      }),
    [addToast, restoreContainer, track, workspaceId],
  );

  const deletePermanently = useCallback(
    (containerId: string): Promise<void> => {
      const run = (): Promise<void> =>
        track(containerId, 'delete', async () => {
          const ok = await deleteContainer(workspaceId, containerId);
          if (
            !ok &&
            !(await offerRetainedArchiveDiscard(
              workspaceId,
              containerId,
              () => {
                void run();
              },
            ))
          ) {
            raiseActionFailure(archiveFailurePlace(workspaceId), {
              source: 'archive-delete',
              message: `Couldn't permanently delete ${itemSubject(workspaceId, containerId)}.`,
              retry: run,
            });
          }
        });
      return run();
    },
    [deleteContainer, track, workspaceId],
  );

  return useMemo(
    () => ({ busy, setArchived, restore, deletePermanently }),
    [busy, setArchived, restore, deletePermanently],
  );
}

export function useArchivedContainerActions(
  workspaceId: string,
  containerId: string,
  archived: boolean,
): ArchivedContainerActions {
  const batch = useArchivedContainerBatchActions(workspaceId);
  const change = batch.busy.get(containerId);
  return useMemo(
    () => ({
      changingState: change === 'state',
      restoring: change === 'restore',
      deleting: change === 'delete',
      setArchived: (nextArchived: boolean): Promise<void> =>
        nextArchived === archived
          ? Promise.resolve()
          : batch.setArchived(containerId, nextArchived),
      restore: (): Promise<void> => batch.restore(containerId),
      deletePermanently: (): Promise<void> =>
        batch.deletePermanently(containerId),
    }),
    [archived, batch, change, containerId],
  );
}
