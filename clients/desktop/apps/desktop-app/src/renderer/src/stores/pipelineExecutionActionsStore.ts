import { create } from 'zustand';

export interface PipelineExecutionActionsInFlight {
  cancellingId: string | null;
  resumingId: string | null;
  retryingIds: ReadonlySet<string>;
  rerunningIds: ReadonlySet<string>;
  debuggingFailureId: string | null;
  chatFollowUpInProgress: boolean;
}

function initialInFlight(): PipelineExecutionActionsInFlight {
  return {
    cancellingId: null,
    resumingId: null,
    retryingIds: new Set<string>(),
    rerunningIds: new Set<string>(),
    debuggingFailureId: null,
    chatFollowUpInProgress: false,
  };
}

export const usePipelineExecutionActionsStore =
  create<PipelineExecutionActionsInFlight>(() => initialInFlight());

export function withInFlightId(
  ids: ReadonlySet<string>,
  executionId: string,
  inFlight: boolean,
): ReadonlySet<string> {
  const next = new Set(ids);
  if (inFlight) {
    next.add(executionId);
  } else {
    next.delete(executionId);
  }
  return next;
}
