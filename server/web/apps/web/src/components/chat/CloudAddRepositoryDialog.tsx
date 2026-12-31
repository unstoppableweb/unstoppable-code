'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { AddRepositoryDialog } from '@canopy/ui-app/code/shell/AddRepositoryDialog';
import { Notice } from '@canopy/ui-shared/components';
import type { CloudWorktreeCombineOperationDto } from '@/lib/cloud/cloud-worktree-combine-contracts';
import {
  CLOUD_WORKTREE_COMBINE_FAILURE_COPY,
  isCloudWorktreeCombinePending,
} from '@/lib/cloud/cloud-worktree-combine-contracts';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import {
  cloudWorktreeCombineStanding,
  type CloudWorktreeCombineAnswer,
  type CloudWorktreeCombineOption,
} from '@/lib/cloud-client/cloud-worktree-combine';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  CLOUD_WORKTREE_COMBINE_ROUTES,
  type CloudWorktreeCombineRead,
  type CloudWorktreeCombineTransport,
} from './cloud-worktree-combine-requests';
import { webCoreCombineTransport } from './web-core-worktree-combine';
import {
  failureMessage,
  retryAfterOf,
  waitFor,
} from './cloud-worktree-lifecycle-requests';
import { CloudRequestError } from './cloud-request-error';

export type CloudAddRepositoryLanding = 'opened' | 'not-listed';

export interface CloudAddRepositoryDialogProps {
  readonly worktree: CloudWorktreeSummaryDto;
  readonly options: readonly CloudWorktreeCombineOption[];
  readonly onCommitted: (
    destination: {
      readonly projectId: string;
      readonly worktreeId: string;
    },
    signal: AbortSignal,
  ) => Promise<CloudAddRepositoryLanding>;
  readonly onSettled: () => void;
  readonly onWorktreeRead?: (worktree: CloudWorktreeSummaryDto) => void;
  readonly onClose: () => void;
  readonly webCore?: WebCoreConnection | null;
}

const POLL_FALLBACK_MS = 2_000;
const PAUSE_NOTICE =
  'Combining pauses this worktree’s cloud environment, so its terminals and background processes end. Its files and chats stay.';
const NOT_LISTED_MESSAGE =
  'Repositories added. The combined project isn’t in the sidebar yet. Refresh the page to open it.';
const BUSY_RETRIES = 5;

interface PendingStart {
  readonly operationId: string;
  readonly selectedWorkspaceIds: readonly string[];
  readonly expectedRevision: number;
  readonly worktree: CloudWorktreeSummaryDto;
}

function isDefinitiveRefusal(error: unknown): boolean {
  return (
    error instanceof CloudRequestError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429 &&
    !error.retryable
  );
}

function sameSelection(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

export function CloudAddRepositoryDialog({
  worktree,
  options,
  onCommitted,
  onSettled,
  onWorktreeRead,
  onClose,
  webCore = null,
}: CloudAddRepositoryDialogProps): JSX.Element {
  const worktreeId = worktree.externalId;
  const [transport] = useState<CloudWorktreeCombineTransport>(() =>
    webCore === null
      ? CLOUD_WORKTREE_COMBINE_ROUTES
      : webCoreCombineTransport(webCore, worktree.workspaceId),
  );
  const [selectedWorkspaceIds, setSelectedWorkspaceIds] = useState<string[]>(
    [],
  );
  const [operation, setOperation] =
    useState<CloudWorktreeCombineOperationDto | null>(null);
  const [following, setFollowing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [landingMessage, setLandingMessage] = useState<string | null>(null);
  const lifetimeRef = useRef<AbortController | null>(null);
  const loopRef = useRef<AbortController | null>(null);
  const pendingStartRef = useRef<PendingStart | null>(null);
  const settledRef = useRef(new Set<string>());
  const ownIdRef = useRef<string | null>(null);
  const savedId = worktree.activeCombine?.id ?? null;
  const [checkingSaved, setCheckingSaved] = useState(savedId !== null);

  useEffect(() => {
    const lifetime = new AbortController();
    lifetimeRef.current = lifetime;
    return () => {
      loopRef.current?.abort();
      lifetime.abort();
    };
  }, []);

  const apply = useCallback(
    async (answer: CloudWorktreeCombineAnswer): Promise<boolean> => {
      const next = answer.operation;
      const terminal =
        next.status === 'committed' ||
        next.status === 'completed' ||
        next.status === 'cancelled';
      if (terminal) pendingStartRef.current = null;
      if (terminal && settledRef.current.has(next.id)) return false;
      if (terminal) settledRef.current.add(next.id);
      if (next.status === 'committed' || next.status === 'completed') {
        setOperation(next);
        const lifetime = lifetimeRef.current;
        if (next.destination === null || lifetime === null) return false;
        const landing = await onCommitted(next.destination, lifetime.signal);
        if (lifetime.signal.aborted) return false;
        if (landing === 'opened') onClose();
        else setLandingMessage(NOT_LISTED_MESSAGE);
        return false;
      }
      if (next.status === 'cancelled') {
        setOperation(null);
        setErrorMessage(
          next.failure === null
            ? null
            : CLOUD_WORKTREE_COMBINE_FAILURE_COPY[next.failure.code],
        );
        onSettled();
        return false;
      }
      setOperation(next);
      if (answer.worktree !== null) onWorktreeRead?.(answer.worktree);
      return isCloudWorktreeCombinePending(next.status);
    },
    [onClose, onCommitted, onSettled, onWorktreeRead],
  );

  const follow = useCallback(
    async (
      operationId: string,
      first: (signal: AbortSignal) => Promise<CloudWorktreeCombineRead>,
    ): Promise<void> => {
      const lifetime = lifetimeRef.current;
      if (lifetime === null || lifetime.signal.aborted) return;
      loopRef.current?.abort();
      const loop = new AbortController();
      loopRef.current = loop;
      const onLifetimeAbort = (): void => loop.abort();
      lifetime.signal.addEventListener('abort', onLifetimeAbort, {
        once: true,
      });
      const { signal } = loop;
      ownIdRef.current = operationId;
      setFollowing(true);
      setErrorMessage(null);
      let busy = 0;
      let next: () => Promise<CloudWorktreeCombineRead> = () => first(signal);
      try {
        for (;;) {
          let read: CloudWorktreeCombineRead;
          try {
            read = await next();
          } catch (error) {
            const retryAfter = retryAfterOf(error);
            if (signal.aborted || retryAfter === null || busy >= BUSY_RETRIES)
              throw error;
            busy += 1;
            if (!(await waitFor(retryAfter * 1000, signal))) return;
            continue;
          }
          if (signal.aborted) return;
          busy = 0;
          const readId = read.answer.operation.id;
          ownIdRef.current = readId;
          if (!(await apply(read.answer)) || signal.aborted) return;
          const delayMs =
            read.retryAfterSeconds === null
              ? POLL_FALLBACK_MS
              : read.retryAfterSeconds * 1000;
          if (!(await waitFor(delayMs, signal))) return;
          next = () => transport.read(worktreeId, readId, signal);
        }
      } catch (error) {
        if (signal.aborted) return;
        setErrorMessage(failureMessage(error));
        if (pendingStartRef.current?.operationId === operationId) {
          if (isDefinitiveRefusal(error)) pendingStartRef.current = null;
          onSettled();
        }
      } finally {
        lifetime.signal.removeEventListener('abort', onLifetimeAbort);
        if (loopRef.current === loop) {
          loopRef.current = null;
          setFollowing(false);
        }
      }
    },
    [apply, onSettled, transport, worktreeId],
  );

  const applyRef = useRef(apply);
  useEffect(() => {
    applyRef.current = apply;
  }, [apply]);

  useEffect(() => {
    if (savedId === null || savedId === ownIdRef.current) return;
    const signal = lifetimeRef.current?.signal;
    if (signal === undefined) return;
    setCheckingSaved(true);
    void transport
      .read(worktreeId, savedId, signal)
      .then(({ answer }) => {
        if (signal.aborted) return;
        setCheckingSaved(false);
        if (ownIdRef.current === savedId) return;
        if (isCloudWorktreeCombinePending(answer.operation.status)) {
          setOperation(answer.operation);
          return;
        }
        void applyRef.current(answer);
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        setCheckingSaved(false);
        setErrorMessage(failureMessage(error));
      });
  }, [savedId, transport, worktreeId]);

  const combine = (): void => {
    if (following || selectedWorkspaceIds.length === 0) return;
    const selected = selectedWorkspaceIds.map((id) => id.toLowerCase());
    const kept = pendingStartRef.current;
    const start: PendingStart =
      kept !== null && sameSelection(kept.selectedWorkspaceIds, selected)
        ? kept
        : {
            operationId: crypto.randomUUID(),
            selectedWorkspaceIds: selected,
            expectedRevision: worktree.lifecycleRevision,
            worktree,
          };
    pendingStartRef.current = start;
    void follow(start.operationId, (signal) =>
      transport.start(worktreeId, start, signal),
    );
  };

  const resume = (): void => {
    if (operation === null || following) return;
    const operationId = operation.id;
    const retry =
      operation.failure?.code ===
      'cloud-worktree-combine-materialization-failed';
    void follow(operationId, (signal) =>
      retry
        ? transport.retry(worktreeId, operationId, signal)
        : transport.read(worktreeId, operationId, signal),
    );
  };

  const cancel = (): void => {
    if (operation === null || cancelling) return;
    const { id: operationId, revision } = operation;
    setCancelling(true);
    void follow(operationId, (signal) =>
      transport.cancel(worktreeId, operationId, revision, signal),
    ).finally(() => {
      if (lifetimeRef.current?.signal.aborted !== true) setCancelling(false);
    });
  };

  const standing =
    operation === null ? null : cloudWorktreeCombineStanding(operation);
  const savedAttempt =
    standing === null
      ? checkingSaved
        ? {
            intent: 'neutral' as const,
            title: 'Adding repositories',
            message: "Checking where this worktree's combine stands…",
            resuming: true,
            cancelling: false,
          }
        : undefined
      : {
          intent: standing.intent,
          title: standing.title,
          message: landingMessage ?? standing.message,
          resuming: following && !cancelling,
          cancelling,
          ...(standing.canResume ? { onResume: resume } : {}),
          ...(standing.canCancel ? { onCancel: cancel } : {}),
        };

  return (
    <AddRepositoryDialog
      onClose={onClose}
      pickerMode="new-worktrees"
      onPickerModeChange={() => {}}
      newWorktreesDescription="Choose one or more projects to add their repositories to this worktree. It moves to a combined project marked Temporary, and the original project stays."
      workspaceOptions={options}
      loadingOptions={false}
      onRefreshOptions={() => {
        setSelectedWorkspaceIds([]);
        onSettled();
      }}
      selectedWorkspaceIds={selectedWorkspaceIds}
      onSelectedWorkspaceIdsChange={setSelectedWorkspaceIds}
      onCombine={combine}
      notices={
        operation === null ? (
          <Notice data-testid="add-repo-to-worktree-modal-pause-notice">
            {PAUSE_NOTICE}
          </Notice>
        ) : null
      }
      savedAttempt={savedAttempt}
      submitting={following}
      errorMessage={errorMessage}
      dismissLabel={operation === null && !following ? 'Cancel' : 'Close'}
      dismissWhileSubmitting
    />
  );
}
