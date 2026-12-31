import { pipelineStartFailedError } from '@canopy/core-runtime/node/pipeline';
import { getStoredPipelinePathWithSource } from '@canopy/execution-engine/pipelines/store-read';
import { savedUserChildWorkflowId } from './saved-child-workflow';
import { pipelineContextResources } from '@canopy/desktop-shared/node/background-execution-context';
import { classifyDaemonPipeline } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { resolveChildPipeline } from '@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver';
import { MAX_NESTED_STEP_DEPTH } from '@canopy/execution-engine/node/pipelines/executor/nesting-limit';
import type { ExecutionOptions } from '@canopy/execution-engine/node/pipelines/executor/types';
import type {
  Pipeline,
  PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import {
  WorkerPipelineHostLaunchSchema,
  type WorkerPipelineHostLaunch,
} from '@canopy/protocol/canopy-core';

export function desktopPipelineParent(
  options: ExecutionOptions,
): WorkerPipelineHostLaunch['parent'] {
  const {
    parentExecutionId,
    parentStepId,
    parentAttempt,
    parentIteration,
    depth = 0,
  } = options;
  if (
    options.childPipelineAuthorizations !== undefined &&
    !WorkerPipelineHostLaunchSchema.shape.childPipelineAuthorizations.safeParse(
      options.childPipelineAuthorizations,
    ).success
  )
    throw pipelineStartFailedError(
      new Error('Invalid child workflow authorization.'),
    );
  if (
    parentAttempt === undefined &&
    parentIteration === undefined &&
    parentExecutionId === undefined &&
    parentStepId === undefined &&
    depth === 0
  )
    return undefined;
  const parent = WorkerPipelineHostLaunchSchema.shape.parent.safeParse({
    parentExecutionId,
    parentStepId,
    parentAttempt,
    parentIteration,
    depth,
  });
  if (
    !parent.success ||
    depth >= MAX_NESTED_STEP_DEPTH ||
    !options.childPipelineAuthorizations?.length
  )
    throw pipelineStartFailedError(
      new Error('Invalid child workflow lineage.'),
    );
  return parent.data;
}

/**
 * Desktop's resource hooks enforce ownership, dependency and review checks
 * that the worker cannot perform. Check the same lookup against the approved
 * graph here. The executor checks it again against the bytes it actually runs.
 * Unclassified children stay behind the existing child_pipeline gate.
 */
export async function checkDesktopPipelineChildren(
  pipeline: Pipeline,
  options: ExecutionOptions,
): Promise<
  { eligible: false } | { eligible: true; requiresNodeRuntime: boolean }
> {
  const {
    runtime,
    cwd,
    repoPath,
    executionContext,
    childPipelineAuthorizations,
  } = options;
  let requiresNodeRuntime = false;
  const visit = async (
    definition: Pipeline,
    source: Pick<
      ExecutionOptions,
      | 'pipelineId'
      | 'pipelineFileDir'
      | 'inlinePipelineResource'
      | 'pipelineSource'
    >,
    depth: number,
  ): Promise<boolean> => {
    const resources = pipelineContextResources(definition, undefined, {
      cwd,
      repoPath,
      pipelineFileDir: source.pipelineFileDir,
      getProjectPipelinesDirCandidates: (root) =>
        runtime.getProjectPipelinesDirCandidates?.(root) ?? [
          runtime.getProjectPipelinesDir(root),
        ],
      bundledActionsDir: runtime.bundledActionsDir,
    });
    const children = resources.filter(
      (resource) => resource.childPipeline !== undefined,
    );
    if (!children.length) return false;
    const owner =
      source.inlinePipelineResource ??
      (await runtime.resolvePipelineContextResource?.(
        {
          pipelineId: source.pipelineId,
          projectId: options.projectId,
          cwd: repoPath ?? cwd,
          pipelineFileDir: source.pipelineFileDir,
          pipelineSource: source.pipelineSource,
        },
        executionContext,
      ));
    for (const { childPipeline, unsupportedTarget } of children) {
      if (!childPipeline || unsupportedTarget) return false;
      if (depth + 1 >= MAX_NESTED_STEP_DEPTH)
        throw pipelineStartFailedError(
          new Error('Child workflow depth exceeded.'),
        );
      const child = await resolveChildPipeline({
        ...childPipeline,
        authorizations: childPipelineAuthorizations,
        parent: owner,
        resolvePipelineResource: async (reference, parent, file) =>
          runtime.resolvePipelineResource?.(
            reference,
            parent,
            file,
            undefined,
            executionContext,
          ),
      });
      const file =
        child.preferenceLocator?.type === 'file'
          ? { cwd: repoPath ?? cwd, filePath: child.preferenceLocator.value }
          : undefined;
      if (owner && options.target) {
        await runtime.resolvePipelineResource?.(
          child.pipelineId,
          owner,
          file,
          {
            cwd,
            repoPath,
            scope: options.target.scope,
            target: options.target,
            projectId: options.projectId,
            worktreeId: options.worktreeId,
          },
          executionContext,
        );
      }
      // CAN-9910: a rollback can hold a saved workflow while its parent
      // runs, and only the app checks the hold as a child starts; a run with
      // one, by ID or by its saved file, stays in the app, as does a child
      // whose stored source could not be read.
      if (await keepsChildInApp(child.pipelineId, child.preferenceLocator))
        return false;
      if (
        child.pipeline.model_aliases?.length ||
        child.pipeline.plugin_collections?.length
      )
        return false;
      const classification = classifyDaemonPipeline(
        child.pipeline,
        {
          runtime,
          repoPath: repoPath ?? cwd,
          onNodeRuntimeRequired: () => {
            requiresNodeRuntime = true;
          },
        },
        { childPipelines: 'host' },
      );
      if (!classification.eligible) return false;
      if (
        classification.childPipelines &&
        !(await visit(
          child.pipeline,
          {
            pipelineId: child.pipelineId,
            pipelineFileDir: child.pipelineFileDir,
            pipelineSource: file,
            ...(!childPipeline.pipelineRef?.trim() && {
              inlinePipelineResource: owner,
            }),
          },
          depth + 1,
        ))
      )
        return false;
    }
    return true;
  };
  return (await visit(pipeline, options, options.depth ?? 0))
    ? { eligible: true, requiresNodeRuntime }
    : { eligible: false };
}

/**
 * CAN-9910: whether a child stays in the app for the rollback-hold check: a
 * saved user workflow, named by ID or by its saved file, or one whose stored
 * source lookup failed for any reason other than not finding it.
 */
async function keepsChildInApp(
  pipelineId: string,
  preferenceLocator?: PipelinePreferenceLocator,
): Promise<boolean> {
  try {
    if (
      (await savedUserChildWorkflowId(pipelineId, preferenceLocator)) !==
      undefined
    )
      return true;
  } catch {
    return true;
  }
  if (preferenceLocator?.type === 'file') return false;
  const lookup = getStoredPipelinePathWithSource(pipelineId);
  return !lookup.success && !lookup.error?.startsWith('Workflow not found:');
}
