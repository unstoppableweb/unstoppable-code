import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import {
  isInsidePipelineRoot,
  networkShareOf,
} from '@canopy/core-runtime/node';
import { pipelineStartFailedError } from '@canopy/core-runtime/node/pipeline';
import { getStoredPipelinePathWithSource } from '@canopy/execution-engine/pipelines/store-read';
import { savedUserChildWorkflowId } from './saved-child-workflow';
import { pipelineContextResources } from '@canopy/desktop-shared/node/background-execution-context';
import {
  classifyDaemonPipeline,
  hasDaemonPullRequestSteps,
  resolveDaemonPipelineInputs,
  type DaemonModelAliasResolution,
  type DaemonPipelineClassification,
  type DaemonPipelineModelSelection,
} from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { resolveChildPipeline } from '@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver';
import { MAX_NESTED_STEP_DEPTH } from '@canopy/execution-engine/node/pipelines/executor/nesting-limit';
import {
  defaultTargetForExecution,
  inferExecutionScope,
} from '@canopy/execution-engine/node/pipelines/executor/pipeline-target-resolver';
import type {
  ExecutionOptions,
  ResolvePipelineTargetResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import type {
  Pipeline,
  PipelinePackageCapabilityOverlay,
  PipelinePreferenceLocator,
  ResolvedPipelinePluginCollectionSnapshot,
} from '@canopy/execution-engine/types/pipeline';
import {
  WorkerPipelineHostLaunchSchema,
  workerPipelineChildAuthorizationsLimit,
  workerPipelineLaunchLimit,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineLaunchLimit,
} from '@canopy/protocol/canopy-core';
import { withWorkflowLimit } from '../canopy-runtime/daemon-route-telemetry';
import { isPathInside } from '../lib/path-safety';
import {
  classifyWithDesktopNodeRuntime,
  needsClaudeWorkerFallback,
  nestsPullRequestStep,
  type DesktopNodeRuntime,
} from './daemon-pipeline-classification';
import {
  childRun,
  knownChildSteps,
  type KnownRun,
} from './daemon-pipeline-child-steps';
import { MAX_MATRIX_VARIANTS } from '@canopy/execution-engine/pipelines/matrix';

type ParentPipeline = Pick<
  Pipeline,
  'jobs' | 'defaults' | 'dependencies' | 'plugin_collections' | 'model_aliases'
>;

function childDepthLimit(depth: number): WorkerPipelineLaunchLimit {
  return workerPipelineLaunchLimit('child_depth', depth, 'items');
}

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
    throw withWorkflowLimit(
      pipelineStartFailedError(
        new Error('Invalid child workflow authorization.'),
      ),
      workerPipelineChildAuthorizationsLimit(
        options.childPipelineAuthorizations,
      ),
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
    throw withWorkflowLimit(
      pipelineStartFailedError(new Error('Invalid child workflow lineage.')),
      depth >= MAX_NESTED_STEP_DEPTH ? childDepthLimit(depth) : undefined,
    );
  return parent.data;
}

function isPackagedChild(
  child: { readonly pipelineRef?: string },
  packageOverlay: PipelinePackageCapabilityOverlay | undefined,
): boolean {
  const reference = child.pipelineRef?.trim();
  return Boolean(
    reference &&
    packageOverlay?.resources.some(
      (resource) =>
        resource.kind === 'child_pipeline' &&
        resource.invocationKeys.includes(reference),
    ),
  );
}

export interface ChildWorkflowCapabilities {
  readonly modelAliases: Readonly<Record<string, DaemonModelAliasResolution>>;
  readonly agentAliases: ReadonlySet<string>;
  readonly pluginCollections: Readonly<
    Record<string, ResolvedPipelinePluginCollectionSnapshot>
  >;
}

interface ChildFolders {
  dataRoot(): Promise<string>;
}

export interface OwnerAnsweredChildren {
  readonly run: KnownRun;
  readonly env: Readonly<Record<string, string>>;
  readonly childSteps?: number;
  readonly pullRequestSteps: boolean;
  readonly folders?: ChildFolders;
  capabilities(
    pipeline: Pipeline,
    pipelineId: string,
    locator: PipelinePreferenceLocator | undefined,
    place: ChildPlace,
  ): Promise<ChildWorkflowCapabilities>;
}

export type ChildPlace = Omit<ResolvePipelineTargetResult, 'target'> & {
  readonly target?: ResolvePipelineTargetResult['target'];
  readonly root: string;
};

type ParentStep = ParentPipeline['jobs'][string]['steps'][number];

function childSteps(definition: ParentPipeline): readonly ParentStep[] {
  return Object.values(definition.jobs)
    .flatMap((job) => job.steps)
    .filter((step) => step.uses === 'builtin/run-pipeline');
}

async function realFolder(folder: string): Promise<string> {
  try {
    return await realpath(folder);
  } catch (error) {
    const parent = path.dirname(folder);
    if (
      parent === folder ||
      typeof error !== 'object' ||
      error === null ||
      Reflect.get(error, 'code') !== 'ENOENT'
    )
      throw error;
    return path.join(await realFolder(parent), path.basename(folder));
  }
}

async function staysInRoot(
  root: string,
  folder: string,
  dataRoot: string,
): Promise<boolean> {
  if (
    networkShareOf(folder) !== networkShareOf(root) ||
    (path.sep === '\\' &&
      networkShareOf(folder) === null &&
      !/^[a-z]:\\/i.test(folder))
  )
    return false;
  const realRoot = await realpath(root);
  const real = await realFolder(folder);
  return (
    isInsidePipelineRoot(realRoot, real) &&
    !(
      isInsidePipelineRoot(realRoot, dataRoot) &&
      isInsidePipelineRoot(dataRoot, real)
    )
  );
}

async function staysInCheckout(cwd: string, file: string): Promise<boolean> {
  return isInsidePipelineRoot(cwd, await realpath(file));
}

export async function readsFromPlainCheckout({
  cwd,
  filePath,
}: NonNullable<ExecutionOptions['pipelineSource']>): Promise<boolean> {
  if (networkShareOf(cwd) !== null) return false;
  try {
    return (
      (await realpath(cwd)) === cwd &&
      (await staysInCheckout(cwd, filePath)) &&
      (await staysInCheckout(cwd, path.dirname(filePath)))
    );
  } catch {
    return false;
  }
}

function movedTo(place: ChildPlace, cwd: string): ChildPlace {
  if (place.scope === 'global') return { ...place, cwd };
  const target =
    place.target ??
    defaultTargetForExecution(place.scope, place.cwd, {
      projectId: place.projectId,
      worktreeId: place.worktreeId,
    });
  return {
    ...place,
    cwd,
    target:
      target.scope === 'worktree'
        ? { ...target, path: cwd }
        : { scope: 'directory', path: cwd },
  };
}

async function childPlace(
  step: ParentStep,
  at: ChildPlace,
  { runtime, executionContext }: ChildCheckOptions,
  folders: ChildFolders,
): Promise<ChildPlace | 'never_starts' | null> {
  const target = step.target?.scope === 'inherit' ? undefined : step.target;
  const inner = step.with?.cwd === undefined ? '' : String(step.with.cwd);
  const movesIn = inner.trim() !== '';
  if (target === undefined && !movesIn) return at;
  const working = step.working_directory ?? '';
  const targetNames =
    target?.scope === 'worktree'
      ? [target.workspace_id, target.worktree.id]
      : target?.scope === 'directory'
        ? [target.path ?? '']
        : [];
  if ([inner, working, ...targetNames].some((name) => name.includes('${{')))
    return null;
  if (movesIn && target?.scope === 'directory' && target.path?.trim())
    return 'never_starts';
  const from = working ? path.resolve(at.cwd, working) : at.cwd;
  if (path.isAbsolute(working) || !isPathInside(at.cwd, from))
    return 'never_starts';
  let place: ChildPlace;
  switch (target?.scope) {
    case 'global':
      place = {
        cwd: from,
        scope: 'global',
        target: { scope: 'global' },
        root: at.root,
      };
      break;
    case 'directory': {
      if (at.scope === 'global') return null;
      const cwd = target.path ? path.resolve(from, target.path) : from;
      place = {
        cwd,
        scope: 'directory',
        target: { scope: 'directory', path: cwd },
        repoPath: cwd,
        root: at.root,
      };
      break;
    }
    case 'worktree': {
      if (!runtime.resolvePipelineTarget) return null;
      await runtime.pipelineOwnership?.authorizeTarget({
        executionContext,
        target: {
          scope: 'worktree',
          workspace_id: target.workspace_id,
          worktree_id: target.worktree.id,
        },
      });
      const resolved = await runtime.resolvePipelineTarget({
        parent: { cwd: from, scope: at.scope },
        requested: target,
      });
      if (
        networkShareOf(resolved.cwd) !== null ||
        (await realpath(resolved.cwd)) !== resolved.cwd
      )
        return null;
      place = { ...resolved, root: resolved.cwd };
      break;
    }
    default:
      place = movedTo(at, from);
  }
  if (place.scope === 'global') return place;
  if (movesIn) {
    const cwd = path.resolve(place.cwd, inner);
    if (path.isAbsolute(inner) || !isPathInside(place.cwd, cwd))
      return 'never_starts';
    place = {
      ...movedTo(place, cwd),
      ...(place.scope === 'directory' && { repoPath: cwd }),
    };
  }
  return (await staysInRoot(place.root, place.cwd, await folders.dataRoot()))
    ? place
    : null;
}

function childStepInputs(
  definition: ParentPipeline,
): readonly (Record<string, string> | undefined)[] {
  return childSteps(definition).map((step) => {
    const raw = step.with?.inputs;
    if (raw === undefined || raw === '') return {};
    if (typeof raw !== 'string' || raw.includes('${{')) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      )
        return undefined;
      return Object.fromEntries(
        Object.entries(parsed).map(([key, value]) => [key, String(value)]),
      );
    } catch {
      return undefined;
    }
  });
}

function namedAtRunTime(child: {
  readonly pipelineRef?: string;
  readonly pipelineYaml?: string;
}): boolean {
  return [child.pipelineRef, child.pipelineYaml].some((value) =>
    value?.includes('${{'),
  );
}

type ChildCheckOptions = Pick<
  ExecutionOptions,
  | 'runtime'
  | 'cwd'
  | 'repoPath'
  | 'executionContext'
  | 'childPipelineAuthorizations'
  | 'projectId'
  | 'worktreeId'
  | 'scope'
  | 'target'
  | 'depth'
  | 'pipelineId'
  | 'pipelineFileDir'
  | 'inlinePipelineResource'
  | 'pipelineSource'
>;

function runPlace(options: ChildCheckOptions): ChildPlace {
  const { cwd, repoPath, projectId, worktreeId, target } = options;
  return {
    cwd,
    scope: target?.scope ?? inferExecutionScope(options),
    ...(target && { target }),
    ...(repoPath !== undefined && { repoPath }),
    ...(projectId !== undefined && { projectId }),
    ...(worktreeId !== undefined && { worktreeId }),
    root:
      repoPath !== undefined && isPathInside(repoPath, cwd) ? repoPath : cwd,
  };
}

export async function checkDesktopPipelineChildren(
  pipeline: ParentPipeline,
  options: ChildCheckOptions,
  packageOverlay?: PipelinePackageCapabilityOverlay,
  resolvedNodeRuntime?: DesktopNodeRuntime,
  onRuntimeMissing?: (error: unknown) => never,
  answered?: OwnerAnsweredChildren,
): Promise<
  | { eligible: false; limit?: WorkerPipelineLaunchLimit }
  | {
      eligible: true;
      requiresNodeRuntime: boolean;
      desktopNodeRuntime: DesktopNodeRuntime | undefined;
      pullRequestSteps: boolean;
      modelSteps: boolean;
      claudeWorkerSteps: boolean;
      browserActions: boolean;
      movesFolder: boolean;
    }
> {
  const { runtime, executionContext, childPipelineAuthorizations } = options;
  const checkout = options.pipelineSource?.cwd;
  let requiresNodeRuntime = false;
  let desktopNodeRuntime = resolvedNodeRuntime;
  let pullRequestSteps = false;
  let modelSteps = false;
  let claudeWorkerSteps = false;
  let browserActions = false;
  let movesFolder = false;
  const budget = { variants: MAX_MATRIX_VARIANTS };
  const visit = async (
    written: ParentPipeline,
    at: ChildPlace,
    source: Pick<
      ExecutionOptions,
      | 'pipelineId'
      | 'pipelineFileDir'
      | 'inlinePipelineResource'
      | 'pipelineSource'
    >,
    depth: number,
    expected?: number,
    run?: KnownRun,
  ): Promise<boolean> => {
    const { cwd, repoPath } = at;
    const known =
      run &&
      knownChildSteps(
        written,
        run,
        { runtime, repoPath: repoPath ?? cwd, packageOverlay },
        budget,
      );
    if (known && expected !== undefined && known.found !== expected)
      return false;
    const definition = known?.definition ?? written;
    const definitionsRoot = source.pipelineSource?.cwd ?? repoPath;
    const resources = pipelineContextResources(definition, undefined, {
      cwd,
      repoPath: definitionsRoot,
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
    if (!children.length) return known !== undefined;
    const inputs = answered ? childStepInputs(definition) : [];
    const steps = answered ? childSteps(definition) : [];
    const owner =
      source.inlinePipelineResource ??
      (await runtime.resolvePipelineContextResource?.(
        {
          pipelineId: source.pipelineId,
          projectId: at.projectId,
          cwd: repoPath ?? cwd,
          pipelineFileDir: source.pipelineFileDir,
          pipelineSource: source.pipelineSource,
        },
        executionContext,
      ));
    for (const [
      index,
      { childPipeline, unsupportedTarget },
    ] of children.entries()) {
      if (!childPipeline || (unsupportedTarget && !answered?.folders))
        return false;
      if (answered && namedAtRunTime(childPipeline)) return false;
      const childDepth = depth + (known?.levels[index] ?? 0) + 1;
      if (childDepth >= MAX_NESTED_STEP_DEPTH)
        throw withWorkflowLimit(
          pipelineStartFailedError(new Error('Child workflow depth exceeded.')),
          childDepthLimit(childDepth),
        );
      const place = answered?.folders
        ? await childPlace(steps[index], at, options, answered.folders)
        : at;
      if (place === null) return false;
      movesFolder ||= place !== at;
      if (place === 'never_starts') continue;
      const working = steps[index]?.working_directory;
      const from = working ? path.resolve(cwd, working) : cwd;
      if (!isPathInside(cwd, from)) continue;
      const child = await resolveChildPipeline({
        ...childPipeline,
        cwd: from,
        authorizations: isPackagedChild(childPipeline, packageOverlay)
          ? undefined
          : childPipelineAuthorizations,
        packageOverlay,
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
      if (child.packaged && !answered) return false;
      const sourceFile =
        child.preferenceLocator?.type === 'file'
          ? {
              cwd: definitionsRoot ?? from,
              filePath: child.preferenceLocator.value,
            }
          : undefined;
      if (
        checkout !== undefined &&
        sourceFile &&
        isInsidePipelineRoot(checkout, sourceFile.filePath) &&
        !(await staysInCheckout(checkout, sourceFile.filePath))
      )
        return false;
      const file = child.packaged ? undefined : sourceFile;
      if (owner && place.target) {
        await runtime.resolvePipelineResource?.(
          child.pipelineId,
          owner,
          file,
          {
            cwd: place.cwd,
            repoPath: place.repoPath,
            scope: place.target.scope,
            target: place.target,
            projectId: place.projectId,
            worktreeId: place.worktreeId,
          },
          executionContext,
        );
      }
      if (
        !answered &&
        (await keepsChildInApp(child.pipelineId, child.preferenceLocator))
      )
        return false;
      if (
        !answered &&
        (child.pipeline.model_aliases?.length ||
          child.pipeline.plugin_collections?.length)
      )
        return false;
      const capabilities = await answered?.capabilities(
        child.pipeline,
        child.pipelineId,
        child.preferenceLocator,
        place,
      );
      const opensPullRequests =
        answered !== undefined && hasDaemonPullRequestSteps(child.pipeline);
      if (opensPullRequests && !answered.pullRequestSteps) return false;
      let selections: DaemonPipelineModelSelection[] = [];
      const walk = classifyWithDesktopNodeRuntime(
        () => ({ ...runtime, ...desktopNodeRuntime }),
        (walkRuntime) => {
          selections = [];
          return classifyDaemonPipeline(
            child.pipeline,
            {
              runtime: walkRuntime,
              repoPath: place.repoPath ?? place.cwd,
              ...(capabilities && {
                env: answered?.env,
                inputs:
                  inputs[index] &&
                  resolveDaemonPipelineInputs(child.pipeline, inputs[index]),
                modelAliases: capabilities.modelAliases,
                pluginCollections: new Set(
                  Object.keys(capabilities.pluginCollections),
                ),
                onModelSelection: (selection): void => {
                  selections.push(selection);
                },
              }),
              ...(packageOverlay && { packageOverlay }),
              onNodeRuntimeRequired: () => {
                requiresNodeRuntime = true;
              },
            },
            capabilities
              ? {
                  childPipelines: 'host',
                  hostSteps: 'owner',
                  modelSteps: 'claude_codex',
                  commitHooks: 'owner',
                  compositeModels: 'resolve',
                  ...(answered?.folders && { childTargets: 'checked' }),
                  ...(opensPullRequests && { repositoryActions: 'brokered' }),
                }
              : { childPipelines: 'host' },
          );
        },
      );
      let classification: DaemonPipelineClassification;
      if ('lookup' in walk) {
        desktopNodeRuntime = await walk.lookup.catch(onRuntimeMissing);
        classification = walk.complete(desktopNodeRuntime);
      } else classification = walk.classification;
      if (!classification.eligible) return false;
      if (nestsPullRequestStep(child.pipeline, selections)) return false;
      pullRequestSteps ||= opensPullRequests;
      modelSteps ||= classification.modelSteps > 0;
      browserActions ||= classification.browserActions === true;
      claudeWorkerSteps ||=
        classification.modelSteps > selections.length ||
        selections.some((selection) =>
          needsClaudeWorkerFallback(selection, capabilities?.agentAliases),
        );
      if (
        classification.childPipelines &&
        !(await visit(
          child.pipeline,
          place === at && from !== cwd ? movedTo(at, from) : place,
          {
            pipelineId: child.pipelineId,
            pipelineFileDir: child.pipelineFileDir,
            pipelineSource: owner && sourceFile,
            ...(!childPipeline.pipelineRef?.trim() && {
              inlinePipelineResource: owner,
            }),
          },
          childDepth,
          classification.childPipelines,
          run && childRun(child.pipeline, run, inputs[index]),
        ))
      )
        return false;
    }
    return true;
  };
  return (await visit(
    pipeline,
    runPlace(options),
    options,
    options.depth ?? 0,
    answered?.childSteps,
    answered?.run,
  ))
    ? {
        eligible: true,
        requiresNodeRuntime,
        desktopNodeRuntime,
        pullRequestSteps,
        modelSteps,
        claudeWorkerSteps,
        browserActions,
        movesFolder,
      }
    : { eligible: false };
}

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
