import type { PlaneQualifiedName } from '../../names';

export const CORE_PIPELINE_CLOUD_RUN_OPERATIONS = [
  'core.pipeline.execution.start',
  'worker.pipeline.execution.get',
  'worker.pipeline.execution.list',
  'worker.pipeline.execution.events',
  'worker.pipeline.execution.cancel',
  'core.pipeline.execution.stepLog.read',
  'core.pipeline.execution.artifact.read',
  'worker.pipeline.execution.resume',
  'worker.pipeline.execution.retry',
  'worker.pipeline.matrixJob.retry',
  'worker.pipeline.matrixVariant.cancel',
] as const satisfies readonly PlaneQualifiedName[];

export type CorePipelineCloudRunOperation =
  (typeof CORE_PIPELINE_CLOUD_RUN_OPERATIONS)[number];

export const CLOUD_PIPELINE_RUN_TARGET_ID = 'cloud_sandbox_worker';
