import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { pipelineLaunchRefusedError } from '@canopy/core-runtime/node/pipeline';
import type { WorkerPipelineHostLaunch } from '@canopy/protocol/canopy-core';
import { refuseForeignLaunchMember } from './pipeline-launch-members';

export function refuseForeignModelProviders(
  operation: string,
  context: Pick<CanopyHandlerContext, 'caller' | 'execution'>,
): void {
  refuseForeignLaunchMember('modelProviders', operation, context);
  refuseForeignLaunchMember('modelTurns', operation, context);
}

export function requireModelProviderOwner(
  launch: Pick<
    WorkerPipelineHostLaunch,
    'modelProviders' | 'modelTurns' | 'ownerBound'
  >,
  unattended: boolean,
): void {
  if (
    (launch.modelProviders !== undefined || launch.modelTurns !== undefined) &&
    (launch.ownerBound !== true || unattended)
  )
    throw pipelineLaunchRefusedError();
}
