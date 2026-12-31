import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkEntryRemovalMode } from '@canopy/ui-app/sidebar';
import {
  selectWorktreeHasLiveDelegates,
  useDelegationActivityStore,
} from '@/stores/delegationActivityStore';
import {
  removalBlockedReason,
  recheckWorktreeRemovalBlockedReason,
} from '@/stores/chat/close-guard';
import {
  selectWorktreeProviderBlocksClose,
  useLiveBackgroundTaskStore,
} from '@/stores/liveBackgroundTaskStore';

export interface WorkEntryRemovalConfirmationInput {
  readonly workspaceId: string;
  readonly entryId: string;
  readonly deleting?: boolean;
  readonly onDelete: (
    entryId: string,
    options: { mode: WorkEntryRemovalMode },
  ) => Promise<void>;
  readonly initialMode?: WorkEntryRemovalMode;
}

export interface WorkEntryRemovalConfirmation {
  readonly removalDisabledReason: string | undefined;
  readonly confirmingRemoval: WorkEntryRemovalMode | null;
  readonly begin: (mode: WorkEntryRemovalMode) => void;
  readonly cancel: () => void;
  readonly confirm: () => Promise<void>;
  readonly busy: boolean;
  readonly blockedReason: string | undefined;
  readonly confirmDisabled: boolean;
}

export function useWorkEntryRemovalDisabledReason(
  workspaceId: string,
  entryId: string,
): string | undefined {
  const hasLiveDelegates = useDelegationActivityStore((state) =>
    selectWorktreeHasLiveDelegates(state, workspaceId, entryId),
  );
  const hasLiveProviderWork = useLiveBackgroundTaskStore((state) =>
    selectWorktreeProviderBlocksClose(state, workspaceId, entryId),
  );
  return removalBlockedReason(
    hasLiveDelegates ? 'delegates' : hasLiveProviderWork ? 'background' : null,
  );
}

export function useWorkEntryRemovalConfirmation({
  workspaceId,
  entryId,
  deleting = false,
  onDelete,
  initialMode,
}: WorkEntryRemovalConfirmationInput): WorkEntryRemovalConfirmation {
  const [confirmingRemoval, setConfirmingRemoval] =
    useState<WorkEntryRemovalMode | null>(initialMode ?? null);
  const [removalRequested, setRemovalRequested] = useState(false);
  const [isRecheckingRemoval, setIsRecheckingRemoval] = useState(false);
  const [removalCheckReason, setRemovalCheckReason] = useState<string>();
  const removalAttemptRef = useRef(0);
  useEffect(
    () => (): void => {
      removalAttemptRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (confirmingRemoval === null) return;
    void useLiveBackgroundTaskStore
      .getState()
      .ensureWorktreesHydrated([
        { projectId: workspaceId, worktreeId: entryId },
      ]);
  }, [confirmingRemoval, entryId, workspaceId]);

  const removalDisabledReason = useWorkEntryRemovalDisabledReason(
    workspaceId,
    entryId,
  );
  useEffect(() => {
    if (removalDisabledReason === undefined) setRemovalCheckReason(undefined);
  }, [removalDisabledReason]);

  const begin = useCallback((mode: WorkEntryRemovalMode): void => {
    removalAttemptRef.current += 1;
    setRemovalCheckReason(undefined);
    setRemovalRequested(false);
    setConfirmingRemoval(mode);
  }, []);
  const cancel = useCallback((): void => {
    removalAttemptRef.current += 1;
    setConfirmingRemoval(null);
  }, []);
  const confirm = useCallback(async (): Promise<void> => {
    if (confirmingRemoval === null || removalRequested || deleting) return;
    removalAttemptRef.current += 1;
    const attempt = removalAttemptRef.current;
    setIsRecheckingRemoval(true);
    setRemovalCheckReason(undefined);
    try {
      const reason = await recheckWorktreeRemovalBlockedReason([
        { projectId: workspaceId, worktreeId: entryId },
      ]);
      if (attempt !== removalAttemptRef.current) return;
      if (reason !== undefined) {
        setRemovalCheckReason(reason);
        return;
      }
      setRemovalRequested(true);
      setIsRecheckingRemoval(false);
      await onDelete(entryId, { mode: confirmingRemoval });
      if (attempt !== removalAttemptRef.current) return;
      setRemovalRequested(false);
      setConfirmingRemoval(null);
    } finally {
      setIsRecheckingRemoval(false);
    }
  }, [
    confirmingRemoval,
    deleting,
    entryId,
    onDelete,
    removalRequested,
    workspaceId,
  ]);

  return {
    removalDisabledReason,
    confirmingRemoval,
    begin,
    cancel,
    confirm,
    busy: removalRequested || deleting,
    blockedReason: removalDisabledReason ?? removalCheckReason,
    confirmDisabled: isRecheckingRemoval,
  };
}
