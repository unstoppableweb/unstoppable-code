'use client';

import { useCallback, useEffect, useRef } from 'react';
import type { RemoveWorktreeInBatch } from '@canopy/ui-app';
import { remoteControlWorktreeBatchRemovalError } from '@/lib/remote-control/worktree-archive-refusals';

export const REMOTE_WORKTREE_REMOVAL_TIMEOUT_MS = 120_000;

export const BATCH_OVERVIEW_REFRESH_DELAY_MS = 250;

export const REMOTE_WORKTREE_REMOVAL_TIMEOUT_MESSAGE =
  'No response from the desktop';

interface SendCommandResponse {
  readonly commandId: string;
  readonly error?: string;
}

export interface UseWorktreeBatchRemovalCommandInput {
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
  readonly completedCommandIds: readonly string[];
  readonly failedCommandErrors: Readonly<Record<string, string | undefined>>;
  readonly isCloudWorkspace: (workspaceLocalId: string) => boolean;
  readonly refreshOverview: () => unknown;
}

interface Waiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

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
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      const cloud = isCloudRef.current(workspaceLocalId);
      const typedRefusal = !cloud && recoverySupportedRef.current;
      try {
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
