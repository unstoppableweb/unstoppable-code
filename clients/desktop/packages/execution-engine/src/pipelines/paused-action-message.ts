import type {
  ExecutionState,
  PipelinePauseCheckpoint,
} from '../types/pipeline';

export function pausedActionMessage(
  state: Pick<ExecutionState, 'status_reasons'>,
  checkpoint: Pick<PipelinePauseCheckpoint, 'job_id' | 'step_id'>,
): string | undefined {
  return state.status_reasons?.find(
    (reason) =>
      reason.kind === 'action_paused' &&
      reason.source.job_id === checkpoint.job_id &&
      reason.source.step_id === checkpoint.step_id,
  )?.diagnostic_message;
}
