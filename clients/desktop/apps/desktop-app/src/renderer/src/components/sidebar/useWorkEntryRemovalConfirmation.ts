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
  /** Owning cowork workspace id; with `entryId` it keys the entry's chats. */
  readonly workspaceId: string;
  readonly entryId: string;
  /** The host is already removing this entry (a batch, a pending removal). */
  readonly deleting?: boolean;
  /** Settles once the removal finished or failed (failures are swallowed). */
  readonly onDelete: (
    entryId: string,
    options: { mode: WorkEntryRemovalMode },
  ) => Promise<void>;
  /** Opens the confirmation at once, for a host that mounts to confirm. */
  readonly initialMode?: WorkEntryRemovalMode;
}

export interface WorkEntryRemovalConfirmation {
  /**
   * Why the entry cannot be archived or deleted right now: live delegates or
   * background work. Its Archive and Delete stay listed, disabled.
   */
  readonly removalDisabledReason: string | undefined;
  /** The open confirmation, or null. */
  readonly confirmingRemoval: WorkEntryRemovalMode | null;
  readonly begin: (mode: WorkEntryRemovalMode) => void;
  readonly cancel: () => void;
  readonly confirm: () => Promise<void>;
  /** The removal is running: the dialog cannot be dismissed until it settles. */
  readonly busy: boolean;
  /** Shown in the dialog and blocks its confirm. */
  readonly blockedReason: string | undefined;
  /** Holds the confirm while live work is re-checked. */
  readonly confirmDisabled: boolean;
}

/**
 * Why a Work Entry cannot be archived, deleted or migrated right now, or
 * undefined. The one renderer read of the removal rule (CAN-9781): every row,
 * menu and confirmation that offers those actions asks it, on every window.
 * A chat in this entry with live managed delegates keeps the entry working
 * (and unremovable) even after its own turn ended. Cowork chats key as
 * `(workspaceId, workEntryId)`.
 */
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

/**
 * A Work Entry's Archive or Delete confirmation: the open dialog, the live
 * work that blocks removal, and the re-check that runs before the entry is
 * removed. One definition for the sidebar's chat rows and the More page's
 * chat cards, so both refuse and confirm a removal the same way.
 */
export function useWorkEntryRemovalConfirmation({
  workspaceId,
  entryId,
  deleting = false,
  onDelete,
  initialMode,
}: WorkEntryRemovalConfirmationInput): WorkEntryRemovalConfirmation {
  const [confirmingRemoval, setConfirmingRemoval] =
    useState<WorkEntryRemovalMode | null>(initialMode ?? null);
  // The confirmation stays open, busy, until the removal settles: a removed
  // entry unmounts with its host, and a failed one closes the dialog.
  const [removalRequested, setRemovalRequested] = useState(false);
  const [isRecheckingRemoval, setIsRecheckingRemoval] = useState(false);
  const [removalCheckReason, setRemovalCheckReason] = useState<string>();
  // Bumped whenever a pending confirmation stops being current (cancel,
  // dismiss, a new confirmation, unmount), so a slow re-check cannot remove.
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
      // A removed entry has unmounted with its host by now; a failed one
      // closes the dialog unless the user already started another attempt.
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
