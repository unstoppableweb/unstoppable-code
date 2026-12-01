'use client';

// ---------------------------------------------------------------------------
// The "Finishing setup" wait for one repository project (REG-3021).
//
// After a create answers 202, or for a project the user opens while its setup
// runs, this reads the stored setup (GET repository: storage only, no GitHub
// or Core call) while the pending UI is on screen. The wait is bounded: reads
// back off from 2 seconds (or the answer's Retry-After) to 8 seconds, and stop
// after 30 seconds. The server cannot tell a running setup from one whose
// holder died, so after the bound the user gets explicit Check again and
// Retry setup instead of an endless spinner.
//
// Retry setup is only ever user-triggered: one POST per press, never a
// background loop, and a rate-limited or refused answer is shown, not
// re-sent. The server refuses Retry setup when it is not offered, with the
// stored code at that code's contract status (409 for a conflict, 422 for a
// manifest failure); that fixed copy is shown and Retry setup is withdrawn.
//
// Reads stop on unmount, on an account or project change, and while the UI is
// not visible. Reaching READY releases the create claim for this project and
// reports it once.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudWorkspaceRepositoryDto } from '@/lib/cloud/cloud-repository-contracts';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { CLOUD_REPOSITORY_RETRY_SETUP_OFFERED } from '@/lib/cloud/cloud-repository-errors';
import { clearRepositoryCreateDraftForClaim } from './cloud-repository-create-draft';
import {
  CloudRepositoryUnreadableError,
  fetchCloudWorkspaceRepository,
  requestCloudRepositoryRetry,
  type CloudRepositorySetupAnswer,
} from './cloud-repository-requests';
import { CloudRequestError } from './cloud-request-error';
import {
  cloudRepositorySetupFailure,
  cloudWorkspaceCreateFailureFromError,
  type CloudWorkspaceCreateFailure,
} from './cloud-workspace-create-payload';

/** How long a pending setup is read before Check again and Retry setup show. */
export const CLOUD_REPOSITORY_SETUP_POLL_BOUND_MS = 30_000;
const FIRST_READ_DELAY_SECONDS = 2;
const MAX_READ_DELAY_SECONDS = 8;

/** Shown when the setup could not be read (the request never answered). */
export const CLOUD_REPOSITORY_SETUP_CHECK_FAILED_MESSAGE =
  "Couldn't check this project's setup. Check again.";

export type CloudRepositorySetupPhase =
  /** The setup has not been read yet. */
  | 'loading'
  /** Setup is running and is being read, within the bound. */
  | 'pending'
  /** Still pending after the bound (or a read failed): Check again, Retry setup. */
  | 'stalled'
  | 'ready'
  /** Setup failed; `canRetry` says whether Retry setup is offered. */
  | 'failed'
  /** The setup could not be read at all; `failure` says why. */
  | 'unavailable';

export interface CloudRepositorySetupController {
  readonly phase: CloudRepositorySetupPhase;
  /** The latest stored repository, or null before the first read. */
  readonly repository: CloudWorkspaceRepositoryDto | null;
  /**
   * What to show: the last failed request (fixed copy), else the stored
   * failure of a FAILED setup, else null.
   */
  readonly failure: CloudWorkspaceCreateFailure | null;
  /** Retry setup is offered right now. */
  readonly canRetry: boolean;
  /** A user-triggered request in flight; disable its control meanwhile. */
  readonly busy: 'checking' | 'retrying' | null;
  /** Check again: one read now; a still-pending setup gets a new bounded wait. */
  readonly refresh: () => void;
  /** Retry setup: one POST to this project's retry route. */
  readonly retry: () => void;
}

export interface UseCloudRepositorySetupOptions {
  /** The page's web core while it has one: Retry setup goes over it (CAN-6110). */
  readonly webCore?: WebCoreConnection | null;
  /** The signed-in account's stable key; a change drops the wait. */
  readonly userKey: string | null;
  /** The project's id (the create's `externalId`). */
  readonly workspaceId: string;
  /** The repository the create answer carried; null reads it once. */
  readonly initial: CloudWorkspaceRepositoryDto | null;
  /** `Retry-After` the create answer carried, for the first read. */
  readonly retryAfterSeconds?: number | null;
  /** Read only while the pending UI is visible. */
  readonly active: boolean;
  /** Setup reached READY (the claim is already released). Called once. */
  readonly onReady?: (repository: CloudWorkspaceRepositoryDto) => void;
}

interface SetupState {
  readonly repository: CloudWorkspaceRepositoryDto | null;
  readonly requestFailure: CloudWorkspaceCreateFailure | null;
  /** The last failed Retry setup's verdict on another attempt; null if none. */
  readonly retryOfferedAfterFailure: boolean | null;
  readonly busy: 'checking' | 'retrying' | null;
  /** `waiting` schedules reads; `stalled` waits for the user. */
  readonly wait: 'waiting' | 'stalled' | 'idle';
  /** Seconds before the next scheduled read. */
  readonly delaySeconds: number;
  /** Bumped by every read that keeps waiting, so the next one is scheduled. */
  readonly reads: number;
}

function initialState(
  repository: CloudWorkspaceRepositoryDto | null,
  retryAfterSeconds: number | null,
): SetupState {
  const pending =
    repository === null || repository.provisioning.state === 'PENDING';
  return {
    repository,
    requestFailure: null,
    retryOfferedAfterFailure: null,
    busy: null,
    wait: pending ? 'waiting' : 'idle',
    // An unknown setup is read at once; a pending one after Retry-After.
    delaySeconds:
      repository === null ? 0 : (retryAfterSeconds ?? FIRST_READ_DELAY_SECONDS),
    reads: 0,
  };
}

function nextDelaySeconds(
  previous: number,
  retryAfterSeconds: number | null,
): number {
  const backoff =
    previous <= 0
      ? FIRST_READ_DELAY_SECONDS
      : Math.min(previous * 2, MAX_READ_DELAY_SECONDS);
  return Math.max(backoff, retryAfterSeconds ?? 0);
}

function setupRequestFailure(error: unknown): CloudWorkspaceCreateFailure {
  if (error instanceof CloudRequestError) {
    return {
      ...cloudWorkspaceCreateFailureFromError(error),
      recovery: 'repository-setup',
    };
  }
  return {
    code: null,
    message:
      error instanceof CloudRepositoryUnreadableError
        ? error.message
        : CLOUD_REPOSITORY_SETUP_CHECK_FAILED_MESSAGE,
    retryable: true,
    retryAfterSeconds: null,
    details: null,
    recovery: 'repository-setup',
  };
}

type SetupRequest = 'poll' | 'check' | 'retry';

export function useCloudRepositorySetup({
  webCore = null,
  userKey,
  workspaceId,
  initial,
  retryAfterSeconds = null,
  active,
  onReady,
}: UseCloudRepositorySetupOptions): CloudRepositorySetupController {
  const identity = `${userKey ?? ''}\u0000${workspaceId}`;
  const [state, setState] = useState<SetupState>(() =>
    initialState(initial, retryAfterSeconds),
  );
  const [stateIdentity, setStateIdentity] = useState(identity);
  if (stateIdentity !== identity) {
    // Another account or project: nothing of the previous wait carries over.
    setStateIdentity(identity);
    setState(initialState(initial, retryAfterSeconds));
  }

  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pollInFlightRef = useRef(false);
  const windowStartedAtRef = useRef<number | null>(null);
  const onReadyRef = useRef(onReady);
  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);

  // Unmount, or another account or project: abort and forget the request in
  // flight, so a late answer can neither release a claim nor report READY.
  useEffect(
    () => (): void => {
      generationRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      pollInFlightRef.current = false;
      windowStartedAtRef.current = null;
    },
    [identity],
  );

  const send = useCallback(
    (request: SetupRequest): void => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const generation = (generationRef.current += 1);
      pollInFlightRef.current = request === 'poll';
      if (request !== 'poll') {
        setState((current) => ({
          ...current,
          busy: request === 'retry' ? 'retrying' : 'checking',
        }));
      }
      const call: Promise<CloudRepositorySetupAnswer> =
        request === 'retry'
          ? requestCloudRepositoryRetry(workspaceId, controller.signal, webCore)
          : fetchCloudWorkspaceRepository(workspaceId, controller.signal);
      call.then(
        ({ repository, retryAfterSeconds: answerRetryAfter }) => {
          if (generation !== generationRef.current) return;
          pollInFlightRef.current = false;
          const settled = repository.provisioning.state;
          // A user-triggered answer that is still pending starts a new
          // bounded wait; a scheduled read continues the current one.
          if (settled !== 'PENDING' || request !== 'poll') {
            windowStartedAtRef.current = null;
          }
          setState((current) => ({
            ...current,
            repository,
            requestFailure: null,
            retryOfferedAfterFailure: null,
            busy: null,
            wait: settled === 'PENDING' ? 'waiting' : 'idle',
            delaySeconds:
              request === 'poll'
                ? nextDelaySeconds(current.delaySeconds, answerRetryAfter)
                : (answerRetryAfter ?? FIRST_READ_DELAY_SECONDS),
            reads: current.reads + 1,
          }));
          if (settled === 'READY') {
            if (userKey !== null) {
              clearRepositoryCreateDraftForClaim(userKey, workspaceId);
            }
            onReadyRef.current?.(repository);
          }
        },
        (error: unknown) => {
          if (generation !== generationRef.current) return;
          pollInFlightRef.current = false;
          windowStartedAtRef.current = null;
          const failure = setupRequestFailure(error);
          setState((current) => ({
            ...current,
            requestFailure: failure,
            retryOfferedAfterFailure:
              request === 'retry'
                ? failure.code === null ||
                  CLOUD_REPOSITORY_RETRY_SETUP_OFFERED[failure.code]
                : current.retryOfferedAfterFailure,
            busy: null,
            // Never re-sent by itself: the user decides what happens next.
            wait: current.wait === 'idle' ? 'idle' : 'stalled',
          }));
        },
      );
    },
    [userKey, webCore, workspaceId],
  );

  // Hidden: a scheduled read in flight is dropped (its answer would land on a
  // UI nobody sees and could report READY behind it), and the bounded wait
  // starts over when the UI shows again, so time spent hidden never stalls
  // it. A request the user pressed for keeps running.
  useEffect(() => {
    if (active) return;
    if (pollInFlightRef.current) {
      generationRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      pollInFlightRef.current = false;
    }
    windowStartedAtRef.current = null;
  }, [active]);

  // The bounded wait. One read is scheduled at a time, only while the UI is
  // visible and no user-triggered request is running; past the bound the wait
  // stalls and waits for Check again or Retry setup.
  useEffect(() => {
    if (
      !active ||
      state.wait !== 'waiting' ||
      state.busy !== null ||
      pollInFlightRef.current
    ) {
      return undefined;
    }
    const now = Date.now();
    windowStartedAtRef.current ??= now;
    const deadline =
      windowStartedAtRef.current + CLOUD_REPOSITORY_SETUP_POLL_BOUND_MS;
    const delayMs = state.delaySeconds * 1000;
    const pastBound = now + delayMs > deadline;
    const timer = setTimeout(
      () => {
        if (pastBound) {
          windowStartedAtRef.current = null;
          setState((current) => ({ ...current, wait: 'stalled' }));
          return;
        }
        send('poll');
      },
      pastBound ? 0 : delayMs,
    );
    return (): void => clearTimeout(timer);
  }, [active, send, state.busy, state.delaySeconds, state.reads, state.wait]);

  const refresh = useCallback((): void => send('check'), [send]);
  const retry = useCallback((): void => send('retry'), [send]);

  const { repository, requestFailure } = state;
  const phase = setupPhase(state);
  return {
    phase,
    repository,
    failure:
      requestFailure ??
      (repository === null
        ? null
        : cloudRepositorySetupFailure(workspaceId, repository)),
    canRetry: setupCanRetry(state, phase),
    busy: state.busy,
    refresh,
    retry,
  };
}

function setupPhase(state: SetupState): CloudRepositorySetupPhase {
  switch (state.repository?.provisioning.state) {
    case undefined:
      return state.requestFailure === null ? 'loading' : 'unavailable';
    case 'READY':
      return 'ready';
    case 'FAILED':
      return 'failed';
    case 'PENDING':
      return state.wait === 'stalled' ? 'stalled' : 'pending';
  }
}

/**
 * Retry setup is offered for a FAILED setup the server marks retryable and
 * for a pending one past the bound; after a failed Retry setup, its answer
 * decides (a refusal withdraws it).
 */
function setupCanRetry(
  state: SetupState,
  phase: CloudRepositorySetupPhase,
): boolean {
  if (state.retryOfferedAfterFailure !== null) {
    return state.retryOfferedAfterFailure;
  }
  if (phase === 'failed')
    return state.repository?.provisioning.retryable === true;
  return phase === 'stalled';
}
