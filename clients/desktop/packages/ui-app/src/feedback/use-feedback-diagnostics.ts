'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FeedbackDiagnosticsExpiredError,
  FeedbackDiagnosticsTooLargeError,
  type FeedbackDiagnosticsSnapshot,
  type FeedbackReportClient,
  type FeedbackReportContext,
  type FeedbackReportError,
} from '@canopy/protocol/feedback-report';

export type FeedbackDiagnosticsState =
  | { status: 'idle' }
  | { status: 'preparing' }
  | { status: 'ready'; snapshot: FeedbackDiagnosticsSnapshot }
  | { status: 'failed'; reason: 'too-large' | 'other' }
  | { status: 'expired' };

export interface FeedbackDiagnostics {
  readonly state: FeedbackDiagnosticsState;
  readonly ensure: (scope: {
    context: FeedbackReportContext;
    error?: FeedbackReportError;
    includeCrashReport?: boolean;
  }) => Promise<FeedbackDiagnosticsSnapshot>;
  readonly discard: () => void;
  readonly markExpired: (snapshotId: string) => void;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

export function useFeedbackDiagnostics(
  client: FeedbackReportClient,
): FeedbackDiagnostics {
  const [state, setState] = useState<FeedbackDiagnosticsState>({
    status: 'idle',
  });
  const current = useRef<FeedbackDiagnosticsSnapshot | null>(null);
  const inFlight = useRef<Promise<FeedbackDiagnosticsSnapshot> | null>(null);
  const generation = useRef(0);
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearExpiryTimer = useCallback((): void => {
    if (expiryTimer.current !== null) clearTimeout(expiryTimer.current);
    expiryTimer.current = null;
  }, []);

  const release = useCallback(
    (snapshot: FeedbackDiagnosticsSnapshot): void => {
      void client.releaseDiagnostics?.(snapshot.id).catch(() => undefined);
    },
    [client],
  );

  const markExpired = useCallback(
    (snapshotId: string): void => {
      const expired = current.current;
      if (expired?.id !== snapshotId) return;
      current.current = null;
      clearExpiryTimer();
      release(expired);
      setState({ status: 'expired' });
    },
    [clearExpiryTimer, release],
  );

  const ensure = useCallback<FeedbackDiagnostics['ensure']>(
    (scope) => {
      if (current.current) return Promise.resolve(current.current);
      if (inFlight.current) return inFlight.current;
      if (!client.prepareDiagnostics)
        return Promise.reject(new Error('Diagnostics are unavailable.'));
      const requested = generation.current;
      setState({ status: 'preparing' });
      const preparing = client
        .prepareDiagnostics(scope)
        .then(
          (snapshot) => {
            if (requested !== generation.current) {
              release(snapshot);
              throw new FeedbackDiagnosticsExpiredError();
            }
            current.current = snapshot;
            setState({ status: 'ready', snapshot });
            const remaining = Date.parse(snapshot.expiresAt) - Date.now();
            expiryTimer.current = setTimeout(
              () => markExpired(snapshot.id),
              Math.min(Math.max(remaining, 0), MAX_TIMER_MS),
            );
            return snapshot;
          },
          (error: unknown) => {
            if (requested === generation.current)
              setState({
                status: 'failed',
                reason:
                  error instanceof FeedbackDiagnosticsTooLargeError
                    ? 'too-large'
                    : 'other',
              });
            throw error;
          },
        )
        .finally(() => {
          if (requested === generation.current) inFlight.current = null;
        });
      inFlight.current = preparing;
      return preparing;
    },
    [client, markExpired, release],
  );

  const discard = useCallback((): void => {
    generation.current += 1;
    inFlight.current = null;
    clearExpiryTimer();
    const snapshot = current.current;
    current.current = null;
    if (snapshot) release(snapshot);
    setState({ status: 'idle' });
  }, [clearExpiryTimer, release]);

  useEffect(
    () => (): void => {
      generation.current += 1;
      inFlight.current = null;
      clearExpiryTimer();
      const snapshot = current.current;
      current.current = null;
      if (snapshot) release(snapshot);
    },
    [clearExpiryTimer, release],
  );

  return { state, ensure, discard, markExpired };
}
