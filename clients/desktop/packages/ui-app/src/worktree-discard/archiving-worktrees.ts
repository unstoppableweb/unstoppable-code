import { useCallback, useSyncExternalStore } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { WorktreeRecoveryListResult } from '@canopy/protocol/canopy-core';

type ListedProject = Pick<WorktreeRecoveryListResult, 'archiving'> & {
  readonly workspaceId: string;
};
interface ArchivingWorktrees {
  keys: ReadonlySet<string>;
  readonly listeners: Set<() => void>;
}

const NONE: ReadonlySet<string> = new Set();
const byClient = new WeakMap<CanopyClient, ArchivingWorktrees>();

function archivingOf(client: CanopyClient): ArchivingWorktrees {
  let archiving = byClient.get(client);
  if (!archiving) {
    archiving = { keys: NONE, listeners: new Set() };
    byClient.set(client, archiving);
  }
  return archiving;
}

function keyOf(workspaceId: string, worktreeId: string): string {
  return JSON.stringify([workspaceId, worktreeId]);
}

export function publishArchivingWorktrees(
  client: CanopyClient,
  projects: readonly ListedProject[],
): void {
  const archiving = archivingOf(client);
  const keys = new Set(
    projects.flatMap(
      (project) =>
        project.archiving?.map(({ worktreeId }) =>
          keyOf(project.workspaceId, worktreeId),
        ) ?? [],
    ),
  );
  if (
    keys.size === archiving.keys.size &&
    [...keys].every((key) => archiving.keys.has(key))
  )
    return;
  archiving.keys = keys.size === 0 ? NONE : keys;
  for (const listener of archiving.listeners) listener();
}

export function useIsWorktreeArchiving(): (
  workspaceId: string,
  worktreeId: string,
) => boolean {
  const client = useOptionalCanopyClient();
  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (!client) return () => undefined;
      const { listeners } = archivingOf(client);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    [client],
  );
  const read = (): ReadonlySet<string> =>
    client ? archivingOf(client).keys : NONE;
  const keys = useSyncExternalStore(subscribe, read, read);
  return useCallback(
    (workspaceId, worktreeId) => keys.has(keyOf(workspaceId, worktreeId)),
    [keys],
  );
}
