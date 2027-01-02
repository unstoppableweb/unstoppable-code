import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { pipelineLaunchRefusedError } from '@canopy/core-runtime/node/pipeline';
import { isDesktopPeerCaller } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  CANOPY_PIPELINE_CONTROL_OPERATIONS,
  type WorkerPipelineHostLaunch,
} from '@canopy/protocol/canopy-core';

const LAUNCH_OPERATIONS: ReadonlySet<string> = new Set([
  'worker.pipeline.execution.start',
  ...CANOPY_PIPELINE_CONTROL_OPERATIONS,
]);

export function refuseForeignLaunchMember(
  member: keyof Pick<
    WorkerPipelineHostLaunch,
    | 'childWorkflows'
    | 'codexPlugins'
    | 'modelProviders'
    | 'modelTurns'
    | 'pipelineSource'
    | 'runtimeModels'
  >,
  operation: string,
  { caller, execution }: Pick<CanopyHandlerContext, 'caller' | 'execution'>,
): void {
  if (
    LAUNCH_OPERATIONS.has(operation) &&
    execution?.pipelineLaunch?.[member] !== undefined &&
    (caller.interfaceKind !== 'desktop' || !isDesktopPeerCaller(caller))
  )
    throw pipelineLaunchRefusedError();
}
