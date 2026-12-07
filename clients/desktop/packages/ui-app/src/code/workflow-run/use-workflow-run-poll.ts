'use client';

import { useEffect, useState } from 'react';
import {
  isTerminalWorkflowRunStatus,
  type WorkflowRunCardState,
} from './workflow-run-types';

const POLL_INTERVAL_MS = 2_000;

/** How a host reads one run, from `WorkflowRunReaderFactory`. */
export interface WorkflowRunReader<T extends WorkflowRunCardState> {
  readonly read: () => Promise<T | null>;
  /** Keep polling after a failed read, as a resuming session can recover. */
  readonly retryOnError: boolean;
}

/**
 * Called when polling starts for a run; `null` when the host can't read it.
 * Keep it stable while the run's identity holds: a new one restarts polling.
 */
export type WorkflowRunReaderFactory<T extends WorkflowRunCardState> =
  () => WorkflowRunReader<T> | null;

interface WorkflowRunPollState<T> {
  identity: string | null;
  run: T | null;
  loading: boolean;
}

/**
 * Load a workflow run-state through the host's reader and poll while it is
 * non-terminal. Returns the latest run-state plus a first-load `loading` flag.
 */
export function useWorkflowRunPoll<T extends WorkflowRunCardState>(
  /** The run's identity in its scope, or `null` when there's no run to read. */
  identity: string | null,
  createReader: WorkflowRunReaderFactory<T>,
  /** Hint from the background process: stop polling once Canopy marks it done. */
  processStatusTerminal: boolean,
): { run: T | null; loading: boolean } {
  const [state, setState] = useState<WorkflowRunPollState<T>>({
    identity: null,
    run: null,
    loading: true,
  });

  useEffect(() => {
    let cancelled = false;
    const reader = createReader();
    if (!identity || !reader) {
      setState({ identity: null, run: null, loading: false });
      return;
    }
    const { read, retryOnError } = reader;

    let timer: ReturnType<typeof setTimeout> | undefined;
    setState((current) =>
      current.identity === identity
        ? current
        : { identity, run: null, loading: true },
    );

    const tick = async (): Promise<void> => {
      try {
        const next = await read();
        if (cancelled) return;
        setState((current) => ({
          identity,
          run: next ?? (current.identity === identity ? current.run : null),
          loading: false,
        }));
        const done =
          processStatusTerminal || isTerminalWorkflowRunStatus(next?.status);
        if (!done && !cancelled) {
          timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
        }
      } catch {
        if (!cancelled) {
          setState((current) => ({
            identity,
            run: current.identity === identity ? current.run : null,
            loading: false,
          }));
          if (retryOnError)
            timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
        }
      }
    };

    void tick();

    return (): void => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [identity, createReader, processStatusTerminal]);

  if (state.identity !== identity) {
    return { run: null, loading: Boolean(identity) };
  }

  return { run: state.run, loading: state.loading };
}
