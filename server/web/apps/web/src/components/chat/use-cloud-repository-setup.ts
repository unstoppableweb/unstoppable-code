'use client';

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

export const CLOUD_REPOSITORY_SETUP_POLL_BOUND_MS = 30_000;
const FIRST_READ_DELAY_SECONDS = 2;
const MAX_READ_DELAY_SECONDS = 8;

export const CLOUD_REPOSITORY_SETUP_CHECK_FAILED_MESSAGE =
  "Couldn't check this project's setup. Check again.";

export type CloudRepositorySetupPhase =
  | 'loading'
  | 'pending'
  | 'stalled'
  | 'ready'
  | 'failed'
  | 'unavailable';

export interface CloudRepositorySetupController {
  readonly phase: CloudRepositorySetupPhase;
  readonly repository: CloudWorkspaceRepositoryDto | null;
  readonly failure: CloudWorkspaceCreateFailure | null;
  readonly canRetry: boolean;
  readonly busy: 'checking' | 'retrying' | null;
  readonly refresh: () => void;
  readonly retry: () => void;
}

export interface UseCloudRepositorySetupOptions {
  readonly webCore?: WebCoreConnection | null;
  readonly userKey: string | null;
  readonly workspaceId: string;
  readonly initial: CloudWorkspaceRepositoryDto | null;
  readonly retryAfterSeconds?: number | null;
  readonly active: boolean;
  readonly onReady?: (repository: CloudWorkspaceRepositoryDto) => void;
}

interface SetupState {
  readonly repository: CloudWorkspaceRepositoryDto | null;
  readonly requestFailure: CloudWorkspaceCreateFailure | null;
  readonly retryOfferedAfterFailure: boolean | null;
  readonly busy: 'checking' | 'retrying' | null;
  readonly wait: 'waiting' | 'stalled' | 'idle';
  readonly delaySeconds: number;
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
            wait: current.wait === 'idle' ? 'idle' : 'stalled',
          }));
        },
      );
    },
    [userKey, webCore, workspaceId],
  );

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
