import type { CanopyHandlerContext } from '@canopy/core-runtime';
import {
  readProjectSourceRoots,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import {
  pipelineExecutionNotFoundError,
  pipelineLaunchRefusedError,
} from '@canopy/core-runtime/node/pipeline';
import { isDesktopPeerCaller } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  WorkerPipelineExecutionResumeParamsSchema,
  WorkerPipelineExecutionRetryParamsSchema,
  WorkerPipelineExecutionStartParamsSchema,
  WorkerPipelineMatrixJobRetryParamsSchema,
  WorkerPipelineMatrixVariantCancelParamsSchema,
} from '@canopy/protocol/canopy-core';
import { trustedRoots } from './pipeline-launch-roots';

interface StoredRunPlace {
  readonly scope?: string;
  readonly target?: { readonly scope: string };
  readonly project_id?: string;
}

interface ProjectFolderRecords {
  readonly resolveScope: FilesystemScopeResolver;
  readonly loadRun: (executionId: string) => Promise<StoredRunPlace | null>;
}

interface ControlParams {
  parse(params: unknown): { readonly executionId: string };
}

const CONTROL_PARAMS = new Map<string, ControlParams>([
  [
    'worker.pipeline.execution.resume',
    WorkerPipelineExecutionResumeParamsSchema,
  ],
  ['worker.pipeline.execution.retry', WorkerPipelineExecutionRetryParamsSchema],
  ['worker.pipeline.matrixJob.retry', WorkerPipelineMatrixJobRetryParamsSchema],
  [
    'worker.pipeline.matrixVariant.cancel',
    WorkerPipelineMatrixVariantCancelParamsSchema,
  ],
]);

function refuseProjectFolder(
  workspaceId: string,
  { resolveScope }: ProjectFolderRecords,
): Promise<void> {
  const scope = { workspaceId };
  return trustedRoots(async () => {
    const roots = await readProjectSourceRoots(
      scope,
      await resolveScope(scope, 'roots'),
    );
    if (roots !== null) throw pipelineLaunchRefusedError();
  });
}

async function refuseProjectFolderControl(
  executionId: string,
  records: ProjectFolderRecords,
): Promise<void> {
  const run = await trustedRoots(() => records.loadRun(executionId));
  if (run === null) throw pipelineExecutionNotFoundError();
  const scope = run.scope ?? run.target?.scope;
  if (scope === 'worktree' || scope === 'global') return;
  if (!run.project_id) throw pipelineLaunchRefusedError();
  await refuseProjectFolder(run.project_id, records);
}

export function refuseForeignProjectFolderRun(
  operation: string,
  params: unknown,
  { caller }: Pick<CanopyHandlerContext, 'caller'>,
  records: ProjectFolderRecords,
): Promise<void> | undefined {
  if (isDesktopPeerCaller(caller)) return undefined;
  if (operation === 'worker.pipeline.execution.start') {
    const { runScope, workspaceId } =
      WorkerPipelineExecutionStartParamsSchema.parse(params);
    return runScope === 'directory' && workspaceId
      ? refuseProjectFolder(workspaceId, records)
      : undefined;
  }
  const control = CONTROL_PARAMS.get(operation);
  return control
    ? refuseProjectFolderControl(control.parse(params).executionId, records)
    : undefined;
}
