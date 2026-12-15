import { useEffect, useState } from 'react';
import { create } from 'zustand';
import type {
  CodeReviewGetRequest,
  CodeReviewGetResponse,
} from '@canopy/desktop-shared/types';
import { isRemoteWindow } from '@/client/relay-call';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';

interface Entry extends Partial<CodeReviewGetResponse> {
  error?: string;
}
const EMPTY: Entry = {};
const useArtifacts = create<{ entries: Record<string, Entry> }>(() => ({
  entries: {},
}));
const subscriptions = new Map<string, { users: number; release: () => void }>();

const RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

function subscribeToReview(
  scope: CodeReviewGetRequest,
  put: (entry: Entry) => void,
): () => void {
  let stopped = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeRecovery: (() => void) | undefined;
  let inFlight = false;
  let recoveredDuringRead = false;

  function stopLoading(): void {
    stopped = true;
    clearTimeout(timer);
    unsubscribeRecovery?.();
    unsubscribeRecovery = undefined;
  }

  function load(): void {
    if (stopped) return;
    if (inFlight) {
      recoveredDuringRead = true;
      return;
    }
    clearTimeout(timer);
    inFlight = true;
    void window.api.codeReview.get(scope).then(
      (result) => {
        if (stopped) return;
        stopLoading();
        put(result);
      },
      (error: unknown) => {
        if (stopped) return;
        inFlight = false;
        const failure = resolveIpcOperationFailure(error);
        if (
          failure?.status === 'unavailable' &&
          failure.retry.kind === 'same_request' &&
          !isRemoteWindow()
        ) {
          // A lapsed lease may never change service health. Try briefly on a
          // timer, then keep listening for recovery until this read is settled.
          // Each recovery signal re-arms the bounded retries, since health is
          // global and this session's lease may still be coming back.
          unsubscribeRecovery ??= window.api.backgroundService.onStatusChanged(
            (status) => {
              if (status.state !== 'ok') return;
              attempt = 0;
              load();
            },
          );
          if (recoveredDuringRead) {
            recoveredDuringRead = false;
            load();
            return;
          }
          const delay = RETRY_DELAYS_MS[attempt++];
          if (delay !== undefined) timer = setTimeout(load, delay);
          return;
        }
        stopLoading();
        put({
          error:
            error instanceof Error
              ? error.message
              : 'Unable to load review artifacts.',
        });
      },
    );
  }

  const unsubscribe = window.api.codeReview.onUpdated((event) => {
    if (
      event.projectId === scope.projectId &&
      event.worktreeId === scope.worktreeId
    ) {
      stopLoading();
      put(event);
    }
  });
  load();
  return (): void => {
    stopLoading();
    unsubscribe();
  };
}

/** Shared worktree artifacts, with no selected file, modal, or chat owner. */
export function useWorktreeReview(
  projectId: string,
  worktreeId: string,
  enabled: boolean,
  visible: boolean,
): Entry {
  const key = `${projectId}/${worktreeId}`;
  const entry = useArtifacts((state) => state.entries[key] ?? EMPTY);
  const [consumerId] = useState(() => crypto.randomUUID());
  useEffect(() => {
    if (!enabled) return;
    let subscription = subscriptions.get(key);
    if (!subscription) {
      const put = (entry: Entry): void =>
        useArtifacts.setState((state) => ({
          entries: { ...state.entries, [key]: entry },
        }));
      const unsubscribe = subscribeToReview({ projectId, worktreeId }, put);
      subscription = {
        users: 0,
        release: (): void => {
          unsubscribe();
          useArtifacts.setState((state) => {
            const entries = { ...state.entries };
            delete entries[key];
            return { entries };
          });
        },
      };
      subscriptions.set(key, subscription);
    }
    subscription.users += 1;
    return (): void => {
      if (--subscription.users === 0) {
        subscription.release();
        subscriptions.delete(key);
      }
    };
  }, [enabled, key, projectId, worktreeId]);
  useEffect(() => {
    if (!enabled || !visible) return;
    void window.api.codeReview.setModalOpen({
      projectId,
      worktreeId,
      consumerId,
      open: true,
    });
    return (): void => {
      void window.api.codeReview.setModalOpen({
        projectId,
        worktreeId,
        consumerId,
        open: false,
      });
    };
  }, [enabled, visible, projectId, worktreeId, consumerId]);
  return enabled ? entry : EMPTY;
}
