import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { pipelineLaunchRefusedError } from '@canopy/core-runtime/node/pipeline';
import type { WorkerPipelineHostLaunch } from '@canopy/protocol/canopy-core';
import { refuseForeignLaunchMember } from './pipeline-launch-members';

export function refuseForeignRuntimeModels(
  operation: string,
  context: Pick<CanopyHandlerContext, 'caller' | 'execution'>,
): void {
  refuseForeignLaunchMember('runtimeModels', operation, context);
}

export function requireRuntimeModelOwner(
  launch: Pick<WorkerPipelineHostLaunch, 'runtimeModels' | 'ownerBound'>,
  unattended: boolean,
): void {
  if (
    launch.runtimeModels !== undefined &&
    (launch.ownerBound !== true || unattended)
  )
    throw pipelineLaunchRefusedError();
}
