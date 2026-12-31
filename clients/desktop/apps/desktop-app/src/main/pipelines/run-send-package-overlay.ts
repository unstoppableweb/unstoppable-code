import path from 'node:path';
import type { PipelineHostActionCaller } from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  filterPipelinePackageOverlayForStep,
  loadPipelinePackageExecutionOverlay,
} from '@canopy/execution-engine/node/pipelines/package-runtime';
import type { PipelinePackageCapabilityOverlay } from '@canopy/execution-engine/types/pipeline';
import { logMainProcessWarn } from '../lib/main-process-logging';

export type RunSendPackageCaller = Pick<
  PipelineHostActionCaller,
  'executionId' | 'jobId' | 'stepId' | 'childId'
>;

export async function runSendPackageOverlay(
  caller: RunSendPackageCaller,
): Promise<PipelinePackageCapabilityOverlay | undefined> {
  if (caller.childId !== undefined) return undefined;
  const { loadExecutionState } =
    await import('@canopy/execution-engine/node/pipelines/executor/execution-state');
  const { getDataDir } = await import('../lib/paths');
  const state = await loadExecutionState(
    caller.executionId,
    path.join(getDataDir(), 'pipeline-executions'),
  ).catch(() => null);
  if (state === null) {
    logMainProcessWarn(
      'Sent without a run package; the run could not be read',
      {
        operation: 'run-send-package-overlay',
      },
    );
    return undefined;
  }
  const snapshot = state.pipeline_package_snapshot;
  if (snapshot === undefined) return undefined;
  const overlay = await loadPipelinePackageExecutionOverlay(snapshot);
  if (overlay === undefined) return undefined;
  const jobId =
    state.job_definitions[caller.jobId]?.logical_job_id ?? caller.jobId;
  return filterPipelinePackageOverlayForStep(
    overlay,
    snapshot.bindings,
    jobId,
    caller.stepId,
  );
}
