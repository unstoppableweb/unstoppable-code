import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
} from 'react';
import type {
  PipelinePauseCheckpoint,
  PipelineScalar,
} from '@canopy/execution-engine/types/pipeline';
import type { PipelineLogViewMode } from '@/lib/pipelineExecutionDetail';

export type PipelinePauseDraftSet = Readonly<
  Record<string, Readonly<Record<string, PipelineScalar>>>
>;

export interface PipelineDetailSessionState {
  readonly stepExpanded: Readonly<Record<string, boolean>>;
  readonly stepLogViewMode: Readonly<Record<string, PipelineLogViewMode>>;
  readonly expandedChildSteps: readonly string[];
  readonly pauseDrafts: Readonly<Record<string, PipelinePauseDraftSet>>;
  readonly scrollTop?: number;
}

export const EMPTY_PIPELINE_DETAIL_SESSION_STATE: PipelineDetailSessionState =
  Object.freeze({
    stepExpanded: Object.freeze({}),
    stepLogViewMode: Object.freeze({}),
    expandedChildSteps: Object.freeze([]),
    pauseDrafts: Object.freeze({}),
  });

export type PipelineDetailSessionUpdater = (
  previous: PipelineDetailSessionState,
) => PipelineDetailSessionState;

export interface PipelineDetailSession {
  read(): PipelineDetailSessionState;
  update(updater: PipelineDetailSessionUpdater): void;
}

export const PipelineDetailSessionContext =
  createContext<PipelineDetailSession | null>(null);

export function usePipelineDetailSession(): PipelineDetailSession | null {
  return useContext(PipelineDetailSessionContext);
}

export function useRetainedSessionValue<T>(
  select: (state: PipelineDetailSessionState) => T | undefined,
): T | undefined {
  const session = usePipelineDetailSession();
  const [retained] = useState<T | undefined>(() =>
    session === null ? undefined : select(session.read()),
  );
  return retained;
}

export function useSessionWriter(): (
  updater: PipelineDetailSessionUpdater,
) => void {
  const session = usePipelineDetailSession();
  const sessionRef = useRef(session);
  sessionRef.current = session;
  return useCallback((updater: PipelineDetailSessionUpdater): void => {
    sessionRef.current?.update(updater);
  }, []);
}

export function stepSessionKey(identity: {
  executionId: string;
  jobId: string;
  stepId: string;
  source: string;
  attempt: number;
  iteration: number;
}): string {
  return [
    identity.executionId,
    identity.jobId,
    identity.stepId,
    identity.source,
    String(identity.attempt),
    String(identity.iteration),
  ].join('\u0000');
}

export type PauseAnswers = Record<string, PipelineScalar>;

export function revalidatePauseDrafts(
  drafts: PipelinePauseDraftSet | undefined,
  checkpoints: readonly PipelinePauseCheckpoint[],
): Record<string, PauseAnswers> {
  const result: Record<string, PauseAnswers> = {};
  if (drafts === undefined) return result;
  for (const checkpoint of checkpoints) {
    const draft = drafts[checkpoint.id];
    if (draft === undefined) continue;
    const fieldKeys = new Set(
      (checkpoint.request?.fields ?? []).map((field) => field.key),
    );
    const answers: PauseAnswers = {};
    for (const [key, value] of Object.entries(draft)) {
      if (fieldKeys.has(key)) answers[key] = value;
    }
    result[checkpoint.id] = answers;
  }
  return result;
}
