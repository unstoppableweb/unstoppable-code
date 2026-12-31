import type {
  ExecutionState,
  Pipeline,
} from '@canopy/execution-engine/types/pipeline';

export function savedPipeline(
  state: Pick<ExecutionState, 'event_name' | 'pipeline_snapshot'>,
): Pipeline {
  const { name, jobs, model_aliases, plugin_collections } =
    state.pipeline_snapshot;
  return {
    name,
    on: state.event_name ?? 'dispatch',
    jobs,
    ...(model_aliases && { model_aliases }),
    ...(plugin_collections && { plugin_collections }),
  };
}
