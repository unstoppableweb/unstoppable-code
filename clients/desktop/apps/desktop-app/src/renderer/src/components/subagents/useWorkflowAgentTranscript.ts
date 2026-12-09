import { useEffect, useRef, useState } from 'react';
import type { ActivityReadWorkflowAgentTranscriptResponse } from '@canopy/desktop-shared/types';
import { extractIpcErrorMessage } from '@/lib/errors';

const WORKFLOW_AGENT_TRANSCRIPT_POLL_INTERVAL_MS = 2_000;

interface WorkflowAgentTranscriptState {
  readonly identity: string | null;
  readonly lines: readonly string[];
  readonly truncated: boolean;
  readonly initialPrompt?: string;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface WorkflowAgentTranscriptResult {
  readonly lines: readonly string[];
  readonly truncated: boolean;
  readonly initialPrompt?: string;
  readonly loading: boolean;
  readonly error: string | null;
}

/** A paired chat's run's agents, read on its computer (CAN-9433). */
export interface PairedWorkflowAgentTranscriptRead {
  /** Names the run, as `transcriptDir` does for this computer's. */
  readonly key: string;
  readonly read: (
    agentId: string,
  ) => Promise<ActivityReadWorkflowAgentTranscriptResponse>;
}

export interface UseWorkflowAgentTranscriptOptions {
  readonly transcriptDir: string | undefined;
  /** Reads a paired chat's run's agents instead of `transcriptDir`'s. */
  readonly pairedRead?: PairedWorkflowAgentTranscriptRead;
  readonly agentId: string;
  readonly live: boolean;
  readonly enabled: boolean;
}

const EMPTY_STATE: WorkflowAgentTranscriptState = {
  identity: null,
  lines: [],
  truncated: false,
  loading: false,
  error: null,
};

function sameResponse(
  state: WorkflowAgentTranscriptState,
  lines: readonly string[],
  truncated: boolean,
  initialPrompt: string | undefined,
): boolean {
  // Every line, not just the last: a later reply can mask a secret in an
  // earlier line that is already shown.
  return (
    state.truncated === truncated &&
    state.initialPrompt === initialPrompt &&
    (state.lines === lines ||
      (state.lines.length === lines.length &&
        state.lines.every((line, index) => line === lines[index])))
  );
}

/** Reads a workflow agent transcript, polling only while its agent is live. */
export function useWorkflowAgentTranscript({
  transcriptDir,
  pairedRead,
  agentId,
  live,
  enabled,
}: UseWorkflowAgentTranscriptOptions): WorkflowAgentTranscriptResult {
  const runKey = pairedRead ? pairedRead.key : transcriptDir;
  const identity =
    enabled && runKey && agentId.length > 0 ? `${runKey}\0${agentId}` : null;
  const [state, setState] = useState<WorkflowAgentTranscriptState>(EMPTY_STATE);
  // A host may hand a new reader on every render. The read restarts only
  // when its run or agent changes, and always calls the latest reader.
  const pairedReadRef = useRef(pairedRead);
  useEffect((): void => {
    pairedReadRef.current = pairedRead;
  });
  const paired = pairedRead !== undefined;

  useEffect((): (() => void) | void => {
    if (!identity || !agentId || (!paired && !transcriptDir)) {
      setState((current) =>
        current.identity === null && !current.loading ? current : EMPTY_STATE,
      );
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState((current) =>
      current.identity === identity
        ? current
        : { ...EMPTY_STATE, identity, loading: true },
    );

    const readTranscript = async (): Promise<void> => {
      try {
        const reader = pairedReadRef.current;
        const response = reader
          ? await reader.read(agentId)
          : transcriptDir
            ? await window.api.activity.readWorkflowAgentTranscript({
                transcriptDir,
                agentId,
              })
            : { lines: [] };
        if (cancelled) return;
        const truncated = response.truncated === true;
        setState((current) => {
          if (
            current.identity === identity &&
            !current.loading &&
            current.error === null &&
            sameResponse(
              current,
              response.lines,
              truncated,
              response.initialPrompt,
            )
          ) {
            return current;
          }
          return {
            identity,
            lines: response.lines,
            truncated,
            ...(response.initialPrompt !== undefined
              ? { initialPrompt: response.initialPrompt }
              : {}),
            loading: false,
            error: null,
          };
        });
      } catch (error: unknown) {
        if (!cancelled) {
          const message = extractIpcErrorMessage(error);
          setState((current) =>
            current.identity === identity &&
            !current.loading &&
            current.error === message
              ? current
              : {
                  ...EMPTY_STATE,
                  identity,
                  loading: false,
                  error: message,
                },
          );
        }
      }

      if (live && !cancelled) {
        timer = setTimeout(
          () => void readTranscript(),
          WORKFLOW_AGENT_TRANSCRIPT_POLL_INTERVAL_MS,
        );
      }
    };

    void readTranscript();
    return (): void => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [agentId, identity, live, paired, transcriptDir]);

  if (identity === null) return EMPTY_STATE;
  if (state.identity !== identity) {
    return {
      lines: [],
      truncated: false,
      loading: true,
      error: null,
    };
  }
  return {
    lines: state.lines,
    truncated: state.truncated,
    ...(state.initialPrompt !== undefined
      ? { initialPrompt: state.initialPrompt }
      : {}),
    loading: state.loading,
    error: state.error,
  };
}
