'use client';

import { useEffect, useState } from 'react';
import {
  isTerminalWorkflowRunStatus,
  type WorkflowRunCardState,
} from './workflow-run-types';

const POLL_INTERVAL_MS = 2_000;

export interface WorkflowRunReader<T extends WorkflowRunCardState> {
  readonly read: () => Promise<T | null>;
  readonly retryOnError: boolean;
}

export type WorkflowRunReaderFactory<T extends WorkflowRunCardState> =
  () => WorkflowRunReader<T> | null;

interface WorkflowRunPollState<T> {
  identity: string | null;
  run: T | null;
  loading: boolean;
}

export function useWorkflowRunPoll<T extends WorkflowRunCardState>(
  identity: string | null,
  createReader: WorkflowRunReaderFactory<T>,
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
