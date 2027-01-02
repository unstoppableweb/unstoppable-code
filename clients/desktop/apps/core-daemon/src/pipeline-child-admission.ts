import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { pipelineLaunchRefusedError } from '@canopy/core-runtime/node/pipeline';
import type { WorkerPipelineHostLaunch } from '@canopy/protocol/canopy-core';
import { refuseForeignLaunchMember } from './pipeline-launch-members';

export function refuseForeignChildWorkflows(
  operation: string,
  context: Pick<CanopyHandlerContext, 'caller' | 'execution'>,
): void {
  refuseForeignLaunchMember('childWorkflows', operation, context);
  refuseForeignLaunchMember('pipelineSource', operation, context);
}

export function requireChildWorkflowOwner(
  launch: Pick<
    WorkerPipelineHostLaunch,
    'childWorkflows' | 'childFolders' | 'pipelineSource' | 'ownerBound'
  >,
  unattended: boolean,
): void {
  if (
    (launch.childFolders !== undefined ||
      launch.pipelineSource !== undefined) &&
    (launch.childWorkflows === undefined || unattended)
  )
    throw pipelineLaunchRefusedError();
  if (launch.childWorkflows !== undefined && launch.ownerBound !== true)
    throw pipelineLaunchRefusedError();
}
