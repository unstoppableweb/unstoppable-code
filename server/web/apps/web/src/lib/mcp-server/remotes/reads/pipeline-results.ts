import type {
  RemoteControlPipelineExecutionListResult,
  RemoteControlPipelineListResult,
  RemoteControlPipelineRun,
} from '@canopy/protocol/remote-control/shell';

/** Validators for a computer's pipeline read results. */

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PIPELINE_ORIGINS = new Set(['bundled', 'user', 'project', 'shared']);
const PIPELINE_TRIGGERS = new Set(['dispatch', 'plan_ready', 'task_ready']);

function validPipelineSummary(value: unknown): boolean {
  if (
    !isObject(value) ||
    typeof value.workspaceLocalId !== 'string' ||
    value.workspaceLocalId.length === 0 ||
    typeof value.worktreeLocalId !== 'string' ||
    value.worktreeLocalId.length === 0 ||
    typeof value.pipelineId !== 'string' ||
    value.pipelineId.length === 0 ||
    typeof value.name !== 'string' ||
    value.name.length === 0
  ) {
    return false;
  }
  if (
    value.description !== undefined &&
    typeof value.description !== 'string'
  ) {
    return false;
  }
  if (
    value.origin !== undefined &&
    (typeof value.origin !== 'string' || !PIPELINE_ORIGINS.has(value.origin))
  ) {
    return false;
  }
  if (
    value.triggerTypes !== undefined &&
    (!Array.isArray(value.triggerTypes) ||
      !value.triggerTypes.every(
        (trigger) =>
          typeof trigger === 'string' && PIPELINE_TRIGGERS.has(trigger),
      ))
  ) {
    return false;
  }
  return true;
}

/** A Portal pipeline run as the desktop's pipeline services return it. */
export function validPipelineRun(
  value: unknown,
): value is RemoteControlPipelineRun {
  if (
    !isObject(value) ||
    typeof value.localId !== 'string' ||
    value.localId.length === 0 ||
    typeof value.pipelineId !== 'string' ||
    value.pipelineId.length === 0 ||
    typeof value.workspaceLocalId !== 'string' ||
    value.workspaceLocalId.length === 0 ||
    typeof value.worktreeLocalId !== 'string' ||
    value.worktreeLocalId.length === 0 ||
    typeof value.status !== 'string' ||
    value.status.length === 0
  ) {
    return false;
  }
  if (
    value.pipelineName !== undefined &&
    typeof value.pipelineName !== 'string'
  ) {
    return false;
  }
  if (value.startedAt !== undefined && typeof value.startedAt !== 'string') {
    return false;
  }
  if (value.finishedAt !== undefined && typeof value.finishedAt !== 'string') {
    return false;
  }
  if (value.outputTail !== undefined && typeof value.outputTail !== 'string') {
    return false;
  }
  if (
    value.progress !== undefined &&
    (!isObject(value.progress) ||
      typeof value.progress.completedSteps !== 'number' ||
      !Number.isSafeInteger(value.progress.completedSteps) ||
      value.progress.completedSteps < 0 ||
      typeof value.progress.totalSteps !== 'number' ||
      !Number.isSafeInteger(value.progress.totalSteps) ||
      value.progress.totalSteps < 0)
  ) {
    return false;
  }
  return true;
}

/**
 * Drops trigger types this build doesn't know from each listed pipeline, so a
 * newer desktop can add one (such as `workflow`) without the whole list
 * reading as invalid.
 */
export function withKnownPipelineTriggers(value: unknown): unknown {
  if (!isObject(value) || !Array.isArray(value.pipelines)) return value;
  return {
    ...value,
    pipelines: value.pipelines.map((pipeline: unknown) =>
      isObject(pipeline) && Array.isArray(pipeline.triggerTypes)
        ? {
            ...pipeline,
            triggerTypes: pipeline.triggerTypes.filter(
              (trigger: unknown) =>
                typeof trigger === 'string' && PIPELINE_TRIGGERS.has(trigger),
            ),
          }
        : pipeline,
    ),
  };
}

/** A pipeline list as the desktop's pipeline services return it. */
export function validPipelineListResult(
  value: unknown,
): value is RemoteControlPipelineListResult {
  return (
    isObject(value) &&
    Array.isArray(value.pipelines) &&
    value.pipelines.every(validPipelineSummary) &&
    (value.truncated === undefined || typeof value.truncated === 'boolean')
  );
}

/** A run list as the desktop's pipeline services return it. */
export function validPipelineExecutionListResult(
  value: unknown,
): value is RemoteControlPipelineExecutionListResult {
  return (
    isObject(value) &&
    Array.isArray(value.runs) &&
    value.runs.every(validPipelineRun) &&
    (value.truncated === undefined || typeof value.truncated === 'boolean')
  );
}
