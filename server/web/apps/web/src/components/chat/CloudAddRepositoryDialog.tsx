'use client';

// ---------------------------------------------------------------------------
// Add repository for a cloud repository worktree (Task 6): the shared Add
// project dialog in New worktrees mode, over the combine routes.
//
// - Combine POSTs an operationId with the worktree's `lifecycleRevision`,
//   then reads the operation on its `Retry-After` until it is decided. The
//   id and body are kept until the attempt settles, so a retry after a lost
//   answer replays the same request instead of starting a second one. A
//   definitive refusal (a non-retryable 4xx) saved nothing, so it drops them
//   and the next Combine sends the worktree's current revision. Only one read
//   loop runs at a time.
// - Closing the dialog only stops reading. A running combine keeps going on
//   the server's sweep; a blocked one keeps the worktree paused until it is
//   resumed or cancelled.
// - A saved attempt (the worktree's `activeCombine`, after a reload or from
//   another tab) is read once and offered to resume or cancel; it never
//   starts by itself. Resuming a failed materialization asks for Core's
//   retry (`…/retry`); any other resume reads.
// - Once COMMIT is recorded the host lands on the moved worktree. A landing
//   that fails is said here, not reported as a failed combine.
// ---------------------------------------------------------------------------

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

/** What the moved worktree's landing came to. */
export type CloudAddRepositoryLanding = 'opened' | 'not-listed';

export interface CloudAddRepositoryDialogProps {
  /** The source worktree as the page last read it. */
  readonly worktree: CloudWorktreeSummaryDto;
  readonly options: readonly CloudWorktreeCombineOption[];
  /**
   * Refresh both projects and open the moved worktree, unless `signal` is
   * aborted by then: the dialog was closed, so nothing is opened.
   */
  readonly onCommitted: (
    destination: {
      readonly projectId: string;
      readonly worktreeId: string;
    },
    signal: AbortSignal,
  ) => Promise<CloudAddRepositoryLanding>;
  /** A combine ended without moving: refresh the listing. */
  readonly onSettled: () => void;
  /**
   * The worktree a still-open combine answered with (its `activeCombine`),
   * so a dialog reopened without a reload offers Resume and Cancel.
   */
  readonly onWorktreeRead?: (worktree: CloudWorktreeSummaryDto) => void;
  readonly onClose: () => void;
  /** With canopy-web-core-client on, the combine goes over it (CAN-6093). */
  readonly webCore?: WebCoreConnection | null;
}

const POLL_FALLBACK_MS = 2_000;
const PAUSE_NOTICE =
  'Combining pauses this worktree’s cloud environment, so its terminals and background processes end. Its files and chats stay.';
const NOT_LISTED_MESSAGE =
  'Repositories added. The combined project isn’t in the sidebar yet. Refresh the page to open it.';
/** Busy answers (with `Retry-After`) a read loop waits out before it stops. */
const BUSY_RETRIES = 5;

/** The start request kept until its attempt settles, for an exact replay. */
interface PendingStart {
  readonly operationId: string;
  readonly selectedWorkspaceIds: readonly string[];
  readonly expectedRevision: number;
  readonly worktree: CloudWorktreeSummaryDto;
}

/**
 * A refusal that saved no operation: a 4xx other than a timeout or a busy
 * answer. Anything else (network, 5xx, unreadable) may have been saved.
 */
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
  // Chosen once: the web core reads a commit off the project the worktree
  // was in when the dialog opened.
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
  /** The one read loop running now; a new one aborts it first. */
  const loopRef = useRef<AbortController | null>(null);
  const pendingStartRef = useRef<PendingStart | null>(null);
  /** Operations whose outcome the host has already been told. */
  const settledRef = useRef(new Set<string>());
  /** The operation this dialog itself follows (started, resumed, cancelled). */
  const ownIdRef = useRef<string | null>(null);
  const savedId = worktree.activeCombine?.id ?? null;
  // A saved attempt's first read can take a while (near the commit it
  // advances the journal); until it answers, the attempt shows busy, never
  // the picker.
  const [checkingSaved, setCheckingSaved] = useState(savedId !== null);

  useEffect(() => {
    const lifetime = new AbortController();
    lifetimeRef.current = lifetime;
    return () => {
      loopRef.current?.abort();
      lifetime.abort();
    };
  }, []);

  /** Apply one answer; true while the operation still needs reading. */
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
        // A closed dialog's landing must not close the one opened since.
        if (lifetime.signal.aborted) return false;
        if (landing === 'opened') onClose();
        else setLandingMessage(NOT_LISTED_MESSAGE);
        return false;
      }
      if (next.status === 'cancelled') {
        // Refused before anything changed, or cancelled: back to the picker.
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

  /**
   * Read the operation on its `Retry-After` until it needs nobody. Aborts
   * the loop running before it, so answers are applied by one loop only.
   */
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
          // The answer's own id: the web core derives it from the key.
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
          // A lost answer may still be saved (the listing shows it as the
          // saved attempt) and is replayed; a definitive refusal is not.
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

  // The host's callbacks change identity with its renders; the read below
  // must not run again for that.
  const applyRef = useRef(apply);
  useEffect(() => {
    applyRef.current = apply;
  }, [apply]);

  // A saved attempt is read once, so the dialog can say where it stands. One
  // this dialog already follows is left to that loop.
  useEffect(() => {
    if (savedId === null || savedId === ownIdRef.current) return;
    const signal = lifetimeRef.current?.signal;
    if (signal === undefined) return;
    setCheckingSaved(true);
    void transport
      .read(worktreeId, savedId, signal)
      .then(({ answer }) => {
        if (signal.aborted) return;
        // Cleared with the answer applied, so the picker never flashes.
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
    // The same selection retries the same request: the server replays it.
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
    // A failed materialization needs Core's retry; a read alone would only
    // record the same failure again.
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
    // `follow` stops the running loop before the cancel is sent.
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
