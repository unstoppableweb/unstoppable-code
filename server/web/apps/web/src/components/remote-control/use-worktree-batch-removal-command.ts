'use client';

import { useCallback, useEffect, useRef } from 'react';
import type { RemoveWorktreeInBatch } from '@canopy/ui-app';
import { remoteControlWorktreeBatchRemovalError } from '@/lib/remote-control/worktree-archive-refusals';

/**
 * How long one Remote Control removal may take before its row fails as
 * unanswered: long enough for a worktree's teardown script.
 */
export const REMOTE_WORKTREE_REMOVAL_TIMEOUT_MS = 120_000;

/**
 * After the last Remote Control item settles, the one overview refresh waits
 * this long.
 */
export const BATCH_OVERVIEW_REFRESH_DELAY_MS = 250;

export const REMOTE_WORKTREE_REMOVAL_TIMEOUT_MESSAGE =
  'No response from the desktop';

interface SendCommandResponse {
  readonly commandId: string;
  /** A waited command reached a terminal FAILED/EXPIRED state. */
  readonly error?: string;
}

export interface UseWorktreeBatchRemovalCommandInput {
  /** The rail can send commands right now. */
  readonly enabled: boolean;
  readonly recoverySupported?: boolean;
  readonly completedCommandResults?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly sendCommand: (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }) => Promise<SendCommandResponse>;
  /** Remote Control commands the desktop finished. */
  readonly completedCommandIds: readonly string[];
  /** Remote Control commands that failed, by id. */
  readonly failedCommandErrors: Readonly<Record<string, string | undefined>>;
  /**
   * A cloud worktree's awaited response is final; a Remote Control one only
   * says the command was queued, so its completion is awaited separately.
   */
  readonly isCloudWorkspace: (workspaceLocalId: string) => boolean;
  readonly refreshOverview: () => unknown;
}

interface Waiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

/**
 * The web rail's bulk removal (CAN-3975): one awaited `portal.worktree.archive`
 * per confirmed worktree, serving Portal and cloud chats through the one
 * merged `sendCommand`. A batch with a Remote Control item triggers one
 * overview refresh, after its last item, rather than one per worktree. A cloud
 * item needs none: its confirmed archive already reconciled the rows, and a
 * late id-less overview refresh there is a full client rebuild (CAN-2837).
 */
export function useWorktreeBatchRemovalCommand({
  enabled,
  recoverySupported = false,
  completedCommandResults,
  sendCommand,
  completedCommandIds,
  failedCommandErrors,
  isCloudWorkspace,
  refreshOverview,
}: UseWorktreeBatchRemovalCommandInput): RemoveWorktreeInBatch | undefined {
  const waitersRef = useRef(new Map<string, Waiter>());
  const completedRef = useRef(completedCommandIds);
  const failedRef = useRef(failedCommandErrors);
  const sendRef = useRef(sendCommand);
  const resultsRef = useRef(completedCommandResults);
  const recoverySupportedRef = useRef(recoverySupported);
  const isCloudRef = useRef(isCloudWorkspace);
  const refreshRef = useRef(refreshOverview);
  const refreshTimerRef = useRef<number | null>(null);
  // A Remote Control item settled and its refresh has not been sent yet.
  const refreshPendingRef = useRef(false);
  useEffect(() => {
    sendRef.current = sendCommand;
    resultsRef.current = completedCommandResults;
    recoverySupportedRef.current = recoverySupported;
    isCloudRef.current = isCloudWorkspace;
    refreshRef.current = refreshOverview;
  });

  useEffect(() => {
    completedRef.current = completedCommandIds;
    failedRef.current = failedCommandErrors;
    for (const [commandId, waiter] of waitersRef.current) {
      const error = failedCommandErrors[commandId];
      if (error !== undefined) waiter.reject(new Error(error));
      else if (completedCommandIds.includes(commandId)) waiter.resolve();
    }
  }, [completedCommandIds, completedCommandResults, failedCommandErrors]);

  // On unmount, pending waits settle as unanswered (clearing their timers)
  // and no refresh is scheduled for a rail that is gone.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    const waiters = waitersRef.current;
    return (): void => {
      mountedRef.current = false;
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      for (const waiter of [...waiters.values()]) {
        waiter.reject(new Error(REMOTE_WORKTREE_REMOVAL_TIMEOUT_MESSAGE));
      }
    };
  }, []);

  const refusalFor = useCallback(
    (commandId: string, requestRecoverySupported: boolean): Error | null => {
      return remoteControlWorktreeBatchRemovalError(
        resultsRef.current?.[commandId],
        requestRecoverySupported,
      );
    },
    [],
  );
  const waitForCompletion = useCallback(
    (commandId: string, requestRecoverySupported: boolean): Promise<void> => {
      const failed = failedRef.current[commandId];
      if (failed !== undefined) return Promise.reject(new Error(failed));
      if (completedRef.current.includes(commandId)) {
        const refusal = refusalFor(commandId, requestRecoverySupported);
        return refusal ? Promise.reject(refusal) : Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const settle = (): void => {
          window.clearTimeout(timer);
          waitersRef.current.delete(commandId);
        };
        const timer = window.setTimeout((): void => {
          settle();
          reject(new Error(REMOTE_WORKTREE_REMOVAL_TIMEOUT_MESSAGE));
        }, REMOTE_WORKTREE_REMOVAL_TIMEOUT_MS);
        waitersRef.current.set(commandId, {
          resolve: (): void => {
            settle();
            const refusal = refusalFor(commandId, requestRecoverySupported);
            if (refusal) reject(refusal);
            else resolve();
          },
          reject: (error): void => {
            settle();
            reject(error);
          },
        });
      });
    },
    [refusalFor],
  );

  const remove = useCallback<RemoveWorktreeInBatch>(
    async (workspaceLocalId, worktreeLocalId, { mode }) => {
      // The runner starts the next item as soon as this one settles, which
      // cancels the pending refresh: only the batch's last item refreshes.
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      const cloud = isCloudRef.current(workspaceLocalId);
      // A streamed answer uses the contract negotiated when it was sent.
      const typedRefusal = !cloud && recoverySupportedRef.current;
      try {
        // `portal.worktree.archive` carries no branch choice.
        const response = await sendRef.current({
          type: 'portal.worktree.archive',
          target: { workspaceLocalId, worktreeLocalId },
          payload: {
            workspaceId: workspaceLocalId,
            worktreeId: worktreeLocalId,
            mode,
            ...(typedRefusal ? { typedRefusal: true } : {}),
          },
        });
        if (response.error !== undefined) throw new Error(response.error);
        if (!cloud) await waitForCompletion(response.commandId, typedRefusal);
      } finally {
        if (!cloud) refreshPendingRef.current = true;
        if (mountedRef.current && refreshPendingRef.current) {
          refreshTimerRef.current = window.setTimeout((): void => {
            refreshTimerRef.current = null;
            refreshPendingRef.current = false;
            void Promise.resolve(refreshRef.current()).catch(() => undefined);
          }, BATCH_OVERVIEW_REFRESH_DELAY_MS);
        }
      }
    },
    [waitForCompletion],
  );

  return enabled ? remove : undefined;
}
