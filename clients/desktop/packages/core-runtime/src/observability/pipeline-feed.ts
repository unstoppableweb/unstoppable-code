import type {
  ExecutionObservabilityIngest,
  PipelineStepOutputObservation,
} from './ports';

export interface PipelineObservabilityFeed<TState> {
  onExecutionEvent(event: { readonly state: TState }): void;
  onStepOutput(event: PipelineStepOutputObservation): void;
}

export function createPipelineObservabilityFeed<TState>(
  ingest: Pick<
    ExecutionObservabilityIngest<TState>,
    'syncPipelineExecutionState' | 'observePipelineOutput'
  >,
): PipelineObservabilityFeed<TState> {
  return {
    onExecutionEvent: (event): void => {
      ingest.syncPipelineExecutionState(event.state);
    },
    onStepOutput: (event): void => {
      ingest.observePipelineOutput(event);
    },
  };
}
