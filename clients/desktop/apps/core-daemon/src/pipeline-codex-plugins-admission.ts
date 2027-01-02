import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { pipelineLaunchRefusedError } from '@canopy/core-runtime/node/pipeline';
import type { WorkerPipelineHostLaunch } from '@canopy/protocol/canopy-core';
import { refuseForeignLaunchMember } from './pipeline-launch-members';

export function refuseForeignCodexPlugins(
  operation: string,
  context: Pick<CanopyHandlerContext, 'caller' | 'execution'>,
): void {
  refuseForeignLaunchMember('codexPlugins', operation, context);
}

export function requireCodexPluginOwner(
  launch: Pick<WorkerPipelineHostLaunch, 'codexPlugins' | 'ownerBound'>,
  unattended: boolean,
): void {
  if (
    launch.codexPlugins !== undefined &&
    (launch.ownerBound !== true || unattended)
  )
    throw pipelineLaunchRefusedError();
}
