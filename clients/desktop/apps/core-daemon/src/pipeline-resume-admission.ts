import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { pipelineLaunchRefusedError } from '@canopy/core-runtime/node/pipeline';
import { isDesktopPeerCaller } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import { CANOPY_PIPELINE_CONTROL_OPERATIONS } from '@canopy/protocol/canopy-core';

export function refuseForeignPipelineResumeChanges(
  operation: string,
  { caller, execution }: Pick<CanopyHandlerContext, 'caller' | 'execution'>,
): void {
  if (
    !execution ||
    !CANOPY_PIPELINE_CONTROL_OPERATIONS.some((control) => control === operation)
  )
    return;
  const { pipelineControl: control, pipelineLaunch: launch } = execution;
  if (control?.claimRevision !== undefined && launch === undefined)
    throw pipelineLaunchRefusedError();
  if (
    (launch !== undefined ||
      control?.cwd !== undefined ||
      control?.repoPath !== undefined ||
      control?.inputs !== undefined) &&
    !isDesktopPeerCaller(caller)
  )
    throw pipelineLaunchRefusedError();
}
