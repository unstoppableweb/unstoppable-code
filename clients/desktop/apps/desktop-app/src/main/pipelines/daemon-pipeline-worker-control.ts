import {
  classifyDaemonPipeline,
  type DaemonDeferredStep,
  type DaemonModelAliasResolution,
  type DaemonPipelineClassification,
  type DaemonPipelineClassifierContext,
  type DaemonPipelineClassifierOptions,
  type DaemonPipelineAppTurn,
  type DaemonPipelineAppTurnSelection,
  type DaemonPipelineModelSelection,
} from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import type { ExecutionRuntime } from '@canopy/execution-engine/node/pipelines/executor/types';
import { resolveReplayLocation } from '@canopy/execution-engine/node/pipelines/executor/replay-location';
import { isRunPipelineStep } from '@canopy/pipeline-interop/cloud-child-workflows';
import { codexServablePluginCollections } from '@canopy/execution-engine/node/pipelines/daemon-host/codex-plugin-mcp';
import { loadPipelinePackageExecutionOverlay } from '@canopy/execution-engine/node/pipelines/package-runtime';
import { resolvePipelineModelAliasTarget } from '@canopy/execution-engine/node/pipelines/executor/step-runner';
import type {
  ExecutionState,
  PipelinePackageCapabilityOverlay,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import {
  isCodexInLaunchCatalog,
  readDaemonLaunchCatalog,
  readDaemonLaunchListsAppTurns,
} from './daemon-pipeline-launch-catalog';
import { getDesktopNodeRuntime } from '../lib/node-runtime';
import { isPathInside } from '../lib/path-safety';
import {
  checkDesktopPipelineChildren,
  readsFromPlainCheckout,
} from './daemon-pipeline-children';
import { resumedRun } from './daemon-pipeline-child-steps';
import {
  classifyWithDesktopNodeRuntime,
  needsClaudeWorkerFallback,
  nestsPullRequestStep,
  runsOnClaudeWorker,
  type DesktopNodeRuntime,
} from './daemon-pipeline-classification';
import { desktopPipelineHostActionsOf } from './pipeline-host-requests';
import type { DaemonRouteReason } from '../canopy-runtime/daemon-route-telemetry';

export const DAEMON_WORKER_CONTROL_REFUSED_MESSAGE =
  "Couldn't continue this workflow run. One of its saved steps can't be checked for the background service.";

export const DAEMON_WORKER_CONTROL_CHILD_WORKFLOWS_MESSAGE =
  "Couldn't continue this workflow run. It starts other workflows, which the background service can't check yet.";

export const DAEMON_WORKER_CONTROL_SHARED_RETRY_MESSAGE =
  "Couldn't retry this workflow run. Its saved copy of the shared workflow is missing or can't be used. Run the workflow again.";

export type DaemonWorkerControlRefusalReason =
  | 'child_workflows'
  | 'shared_workflow_retry'
  | 'unchecked_step';

const REFUSAL_MESSAGES: Readonly<
  Record<DaemonWorkerControlRefusalReason, string>
> = {
  child_workflows: DAEMON_WORKER_CONTROL_CHILD_WORKFLOWS_MESSAGE,
  shared_workflow_retry: DAEMON_WORKER_CONTROL_SHARED_RETRY_MESSAGE,
  unchecked_step: DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
};

export class DaemonWorkerControlRefusedError extends Error {
  readonly refusalCause: unknown;

  constructor(
    readonly reason: DaemonWorkerControlRefusalReason,
    options: { readonly cause?: unknown } = {},
  ) {
    super(REFUSAL_MESSAGES[reason]);
    this.name = 'DaemonWorkerControlRefusedError';
    this.refusalCause = options.cause;
  }
}

interface DaemonRunMarkFlags {
  readonly ownerBound: boolean;
  readonly modelSteps: boolean;
  readonly commitHooks: boolean;
  readonly desktopNodeRuntime?: true;
  readonly repositoryActions?: true;
  readonly codexPlugins?: true;
  readonly childWorkflows?: true;
  readonly childFolders?: true;
  readonly runtimeActions?: true;
  readonly runtimeModels?: true;
  readonly modelProviders?: true;
  readonly appTurns?: readonly DaemonPipelineAppTurn[];
  readonly damaged?: true;
}

export function daemonStrictControlMode(
  mark: DaemonRunMarkFlags,
  strictMcpDiffers: boolean,
): 'worker' | 'host' | null {
  if (mark.damaged) return 'worker';
  if ((mark.modelSteps || mark.commitHooks) && !strictMcpDiffers) return null;
  return mark.ownerBound ? 'host' : 'worker';
}

export type DaemonWorkerControlTarget = 'daemon' | 'relaunch' | 'app';

export interface DaemonWorkerControlReplayAt {
  readonly cwd?: string;
  readonly repoPath?: string;
  readonly inputs?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
}

export type DaemonControlAppReason = Exclude<
  DaemonRouteReason<'workflow_controls'>,
  'served'
>;

export interface DaemonWorkerControlCheck {
  readonly mode: 'worker' | 'host';
  readonly mark: DaemonRunMarkFlags;
  readonly replayAt?: DaemonWorkerControlReplayAt;
  readonly failedOnlyRetry?: boolean;
  readonly claudeWorkerStrictMcp?: boolean;
  readonly onApp?: (reason: DaemonControlAppReason) => void;
}

function leaveDaemon<Target extends 'relaunch' | 'app'>(
  { onApp }: Pick<DaemonWorkerControlCheck, 'onApp'>,
  target: Target,
  reason: DaemonControlAppReason,
): Target {
  onApp?.(reason);
  return target;
}

function modelAppReason(
  models: DaemonPipelineClassification,
  selections: readonly DaemonPipelineModelSelection[],
  appTurns: readonly DaemonPipelineAppTurnSelection[],
  stored: ExecutionState,
  mark: DaemonRunMarkFlags,
  unknownClaudeModel: boolean,
): DaemonControlAppReason {
  const modelSteps = [...selections, ...appTurns];
  if (!models.eligible)
    switch (models.reason) {
      case 'child_pipeline':
      case 'model_provider':
      case 'model_action':
      case 'dynamic_model':
      case 'model_alias':
      case 'plugin_collections':
        return models.reason;
      default:
        return 'model_step';
    }
  if (
    unknownClaudeModel ||
    selections.some((selection) => needsClaudeWorkerFallback(selection))
  )
    return 'strict_mcp';
  if (
    !mark.commitHooks &&
    !mark.runtimeModels &&
    modelSteps.some(({ action }) => action === 'git-commit-push')
  )
    return 'commit_hooks';
  if (
    !mark.runtimeModels &&
    nestsPullRequestStep(stored.pipeline_snapshot, modelSteps)
  )
    return 'nested_pull_request';
  return hasClaudeRecoveryCheckpoint(stored)
    ? 'claude_recovery'
    : 'launch_catalog';
}

function replayRepoPath(
  state: ExecutionState,
  explicit: string | undefined,
): string | undefined {
  return (
    explicit ??
    state.repo_path ??
    (state.target?.scope === 'worktree' ? state.target.path : undefined)
  );
}

export function isClaudeRecoveryStep(
  step: Pick<StepResult, 'agent_recovery'>,
): boolean {
  return (
    step.agent_recovery !== undefined &&
    (step.agent_recovery.harness ?? 'claude') === 'claude'
  );
}

function hasClaudeRecoveryCheckpoint(stored: ExecutionState): boolean {
  return Object.values(stored.jobs ?? {}).some((job) =>
    Object.values(job.steps ?? {}).some(isClaudeRecoveryStep),
  );
}

export function mayHoldTerminalCheckpoint(
  stored: ExecutionState,
  ranInDaemon: boolean,
): boolean {
  return Object.values(stored.jobs ?? {}).some((job) =>
    Object.values(job.steps ?? {}).some(
      (step) =>
        isClaudeRecoveryStep(step) && (step.agentTerminalMode ?? !ranInDaemon),
    ),
  );
}

async function checkoutIdentity(folder: string): Promise<string> {
  try {
    return await realpath(folder);
  } catch {
    return path.resolve(folder);
  }
}

async function requireFolders(
  folders: readonly (string | undefined)[],
): Promise<void> {
  for (const folder of new Set(folders)) {
    if (folder === undefined) continue;
    const found = await stat(folder).catch((error: unknown) => {
      throw new DaemonWorkerControlRefusedError('unchecked_step', {
        cause: error,
      });
    });
    if (!found.isDirectory())
      throw new DaemonWorkerControlRefusedError('unchecked_step', {
        cause: new Error(`Not a folder: ${folder}`),
      });
  }
}

function runtimeRefused(error: unknown): never {
  throw new DaemonWorkerControlRefusedError('unchecked_step', { cause: error });
}

function startsChildren(stored: ExecutionState): boolean {
  return Object.values(stored.pipeline_snapshot.jobs).some((job) =>
    job.steps.some(isRunPipelineStep),
  );
}

function hasCheckableChildren(
  stored: ExecutionState,
  answersChildren = false,
): boolean {
  return (
    stored.parent_execution_id === undefined &&
    (answersChildren ||
      (Boolean(stored.child_pipeline_authorizations?.length) &&
        startsChildren(stored)))
  );
}

async function staysInCheckout(
  { target }: ExecutionState,
  { cwd, repoPath }: DaemonWorkerControlReplayAt,
): Promise<boolean> {
  const brought = [cwd, repoPath].filter((folder) => folder !== undefined);
  if (brought.length === 0) return true;
  if (target === undefined || target.scope === 'global') return false;
  try {
    const root = await realpath(target.path);
    for (const folder of brought) {
      if (!path.isAbsolute(folder)) return false;
      const real = await realpath(folder);
      if (!isPathInside(root, real) || !(await stat(real)).isDirectory())
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function childAppReason(
  replay: ExecutionState,
  replayAt: DaemonWorkerControlReplayAt,
): Promise<DaemonControlAppReason> {
  return (await staysInCheckout(replay, replayAt))
    ? 'child_pipeline'
    : 'outside_checkout';
}

async function passingChildren(
  replay: ExecutionState,
  runtime: ExecutionRuntime,
  replayAt: DaemonWorkerControlReplayAt,
  packageOverlay: PipelinePackageCapabilityOverlay | undefined,
  desktopNodeRuntime?: DesktopNodeRuntime,
  answered?: {
    readonly pullRequestSteps: boolean;
    readonly childFolders: boolean;
  },
): Promise<{
  readonly requiresNodeRuntime: boolean;
  readonly desktopNodeRuntime: DesktopNodeRuntime | undefined;
  readonly claudeWorkerSteps: boolean;
} | null> {
  if (!(await staysInCheckout(replay, replayAt))) return null;
  if (
    replay.pipeline_source &&
    !(await readsFromPlainCheckout(replay.pipeline_source))
  )
    return null;
  const options = {
    runtime,
    cwd: replay.cwd,
    repoPath: replayAt.repoPath ?? replay.repo_path,
    executionContext: replay.execution_context,
    childPipelineAuthorizations: replay.child_pipeline_authorizations,
    projectId: replay.project_id,
    worktreeId: replay.worktree_id,
    target: replay.target,
    pipelineId: replay.pipeline_id,
    pipelineFileDir: replay.pipeline_file_dir,
    pipelineSource: replay.pipeline_source,
  };
  try {
    if (replay.child_pipeline_authorizations?.length) {
      const checked = await checkDesktopPipelineChildren(
        replay.pipeline_snapshot,
        options,
        packageOverlay,
        desktopNodeRuntime,
        runtimeRefused,
      );
      if (checked.eligible) return checked;
    }
    if (!answered) return null;
    const { checkOwnerAnsweredChildren } =
      await import('./daemon-pipeline-route');
    const checked = await checkOwnerAnsweredChildren(
      replay.pipeline_snapshot,
      options,
      {
        run: resumedRun(replay, replayAt.inputs),
        env: { ...replay.env, ...replayAt.env },
        pullRequestSteps: answered.pullRequestSteps,
        childFolders: answered.childFolders,
        packageOverlay,
        desktopNodeRuntime,
      },
    );
    return checked.eligible ? checked : null;
  } catch (error) {
    if (error instanceof DaemonWorkerControlRefusedError) throw error;
    return null;
  }
}

export async function daemonFailedRetrySource(
  stored: ExecutionState,
): Promise<ExecutionState> {
  if (
    stored.shared_pipeline_source === undefined ||
    stored.child_pipeline_authorizations?.length
  )
    return stored;
  const { sharedRetrySource } =
    await import('@canopy/execution-engine/node/pipelines/executor');
  return sharedRetrySource(stored).catch((error: unknown) => {
    throw new DaemonWorkerControlRefusedError('shared_workflow_retry', {
      cause: error,
    });
  });
}

export async function daemonChildWorkflowsTarget(
  stored: ExecutionState,
  runtime: ExecutionRuntime,
  check: Omit<DaemonWorkerControlCheck, 'mode'>,
): Promise<DaemonWorkerControlTarget> {
  const { mark } = check;
  if (
    check.failedOnlyRetry &&
    stored.shared_pipeline_source !== undefined &&
    (stored.child_pipeline_authorizations?.length ||
      stored.parent_execution_id !== undefined ||
      mark.childWorkflows === true ||
      startsChildren(stored))
  )
    return leaveDaemon(check, 'app', 'shared_workflow_retry');
  const answersChildren = !mark.damaged && mark.childWorkflows === true;
  if (!hasCheckableChildren(stored, answersChildren)) return 'daemon';
  let replay: ExecutionState;
  let packageOverlay: PipelinePackageCapabilityOverlay | undefined;
  try {
    replay = await resolveReplayLocation(stored, runtime);
    packageOverlay = await loadPipelinePackageExecutionOverlay(
      replay.pipeline_package_snapshot,
    );
  } catch {
    return leaveDaemon(check, 'app', 'replay_location');
  }
  const children = await passingChildren(
    replay,
    runtime,
    check.replayAt ?? {},
    packageOverlay,
    undefined,
    answersChildren
      ? {
          pullRequestSteps: mark.repositoryActions === true,
          childFolders: mark.childFolders === true,
        }
      : undefined,
  );
  if (!children)
    return leaveDaemon(
      check,
      'app',
      await childAppReason(replay, check.replayAt ?? {}),
    );
  if (children.claudeWorkerSteps && check.claudeWorkerStrictMcp === true)
    return leaveDaemon(check, 'app', 'strict_mcp');
  return children.requiresNodeRuntime && mark.desktopNodeRuntime !== true
    ? leaveDaemon(check, 'relaunch', 'node_runtime')
    : 'daemon';
}

async function storedModelAliases(
  stored: ExecutionState,
  codexCollections: ReadonlySet<string>,
  resolveAgent: Parameters<typeof resolvePipelineModelAliasTarget>[2],
): Promise<Record<string, DaemonModelAliasResolution>> {
  const modelAliases: Record<string, DaemonModelAliasResolution> = {};
  for (const alias of stored.pipeline_snapshot.model_aliases ?? []) {
    const target = await resolvePipelineModelAliasTarget(
      alias,
      stored.model_alias_preferences?.[alias.id],
      resolveAgent,
    );
    if (!target) continue;
    modelAliases[alias.id] = {
      base: target.base,
      plugins: target.plugins,
      codexPlugins:
        target.pluginSource?.kind === 'collection' &&
        codexCollections.has(target.pluginSource.collectionId),
    };
  }
  return modelAliases;
}

function isListedAppTurn(
  listed: readonly DaemonPipelineAppTurn[] | undefined,
  turn: DaemonPipelineAppTurn,
): boolean {
  return (
    listed?.some(
      ({ jobId, stepIndex, model }) =>
        jobId === turn.jobId &&
        stepIndex === turn.stepIndex &&
        model === turn.model,
    ) === true
  );
}

export async function daemonAppTurnsTarget(
  stored: ExecutionState,
  runtime: ExecutionRuntime,
  check: Pick<DaemonWorkerControlCheck, 'mark' | 'replayAt' | 'onApp'>,
): Promise<'daemon' | 'app'> {
  const { mark, replayAt } = check;
  if (
    mark.damaged ||
    (!mark.appTurns &&
      !(await readDaemonLaunchListsAppTurns(runtime.executionsDir, stored.id)))
  )
    return 'daemon';
  try {
    const replay = await resolveReplayLocation(stored, runtime);
    const packageOverlay = await loadPipelinePackageExecutionOverlay(
      replay.pipeline_package_snapshot,
    );
    const collections = stored.resolved_plugin_collections ?? {};
    const codexCollections = codexServablePluginCollections(collections);
    const modelAliases = await storedModelAliases(
      replay,
      codexCollections,
      (agentId) =>
        runtime.resolvePipelineAgentModelAlias?.(agentId, {
          projectId: stored.project_id,
          worktreeId: stored.worktree_id,
          executionContext: stored.execution_context,
        }) ?? Promise.resolve(null),
    );
    let unlisted = false;
    const walk = classifyWithDesktopNodeRuntime(
      () => runtime,
      (walkRuntime) =>
        classifyDaemonPipeline(
          replay.pipeline_snapshot,
          {
            ...(packageOverlay && {
              packageOverlay,
              packageBindings: replay.pipeline_package_snapshot?.bindings,
            }),
            ...(mark.runtimeActions && {
              onStepDeferred: (): void => undefined,
            }),
            onAppTurn: (turn): void => {
              unlisted ||= !isListedAppTurn(mark.appTurns, turn);
            },
            runtime: walkRuntime,
            repoPath: replayRepoPath(replay, replayAt?.repoPath),
            modelAliases,
            pluginCollections: new Set(Object.keys(collections)),
            codexPluginCollections: codexCollections,
            inputs: { ...stored.inputs, ...replayAt?.inputs },
            env: { ...stored.env, ...replayAt?.env },
          },
          {
            hostSteps: 'owner',
            sendInputs: 'owner',
            childPipelines: 'host',
            childTargets: 'checked',
            modelSteps: 'claude_codex',
            compositeModels: 'resolve',
            commitHooks: 'owner',
            repositoryActions: 'brokered',
            codexPlugins: 'owner',
            runtimeModels: mark.runtimeModels ? 'owner' : 'refuse',
            modelProviders: 'owner',
            modelTurns: 'owner',
          },
        ),
    );
    const classification =
      'lookup' in walk ? walk.complete(await walk.lookup) : walk.classification;
    if (!classification.eligible && classification.reason === 'model_provider')
      return leaveDaemon(check, 'app', 'model_provider');
    return unlisted ? leaveDaemon(check, 'app', 'launch_catalog') : 'daemon';
  } catch {
    return 'daemon';
  }
}

export async function daemonWorkerControlTarget(
  stored: ExecutionState,
  runtime: ExecutionRuntime,
  check: DaemonWorkerControlCheck,
): Promise<DaemonWorkerControlTarget> {
  const displacedOnly =
    !check.mark.damaged && (check.mark.modelSteps || check.mark.commitHooks);
  const checksChildren = !displacedOnly && hasCheckableChildren(stored);
  if (
    !displacedOnly &&
    !checksChildren &&
    stored.child_pipeline_authorizations?.length
  )
    throw new DaemonWorkerControlRefusedError('child_workflows');
  if (
    check.failedOnlyRetry &&
    stored.shared_pipeline_source !== undefined &&
    (stored.child_pipeline_authorizations?.length ||
      stored.parent_execution_id !== undefined)
  )
    return leaveDaemon(check, 'app', 'shared_workflow_retry');
  const replay = await resolveReplayLocation(stored, runtime).catch(
    (error: unknown) => {
      throw new DaemonWorkerControlRefusedError('unchecked_step', {
        cause: error,
      });
    },
  );
  const snapshot = replay.pipeline_snapshot;
  const repoPath = replayRepoPath(replay, check.replayAt?.repoPath);
  const global = (replay.target?.scope ?? replay.scope) === 'global';
  await requireFolders([
    global ? undefined : replay.cwd,
    repoPath,
    replay.execution_checkout_root ?? undefined,
    replay.target && replay.target.scope !== 'global'
      ? replay.target.path
      : undefined,
  ]);
  const options: DaemonPipelineClassifierOptions = {
    hostSteps:
      check.mode === 'host' &&
      desktopPipelineHostActionsOf(runtime) !== undefined
        ? 'owner'
        : 'refuse',
    modelSteps: 'refuse',
    pastModelSteps: 'check',
    commitHooks: 'refuse',
    compositeModels: 'refuse',
    sendInputs: check.mode === 'host' ? 'owner' : 'refuse',
    childPipelines: checksChildren ? 'host' : 'refuse',
  };
  const packageOverlay = await loadPipelinePackageExecutionOverlay(
    replay.pipeline_package_snapshot,
  ).catch((error: unknown) => {
    throw new DaemonWorkerControlRefusedError('unchecked_step', {
      cause: error,
    });
  });
  let requiresNodeRuntime = false;
  let uncheckedSteps = false;
  const collections = stored.resolved_plugin_collections ?? {};
  const codexCollections =
    !check.mark.damaged && check.mark.modelSteps
      ? codexServablePluginCollections(collections)
      : undefined;
  const launchCatalog = codexCollections
    ? await readDaemonLaunchCatalog(runtime.executionsDir, stored.id)
    : null;
  const modelAliases = codexCollections
    ? await storedModelAliases(replay, codexCollections, () =>
        Promise.resolve(null),
      )
    : {};
  let modelReason = (): DaemonControlAppReason => 'model_step';
  const walk = classifyWithDesktopNodeRuntime(
    () => runtime,
    (walkRuntime) => {
      requiresNodeRuntime = false;
      uncheckedSteps = false;
      const context: DaemonPipelineClassifierContext = {
        runtime: walkRuntime,
        repoPath,
        ...(packageOverlay && {
          packageOverlay,
          packageBindings: replay.pipeline_package_snapshot?.bindings,
        }),
        pluginCollections: new Set(Object.keys(collections)),
        onNodeRuntimeRequired: (): void => {
          requiresNodeRuntime = true;
        },
        ...(check.mark.runtimeActions && {
          onStepDeferred: ({ unchecked }: DaemonDeferredStep): void => {
            uncheckedSteps ||= unchecked;
          },
        }),
      };
      const checked = classifyDaemonPipeline(snapshot, context, options);
      if (
        !codexCollections ||
        checked.eligible ||
        checked.reason !== 'model_step'
      )
        return checked;
      let needsApp = false;
      let unknownClaudeModel = false;
      const selections: DaemonPipelineModelSelection[] = [];
      const appTurns: DaemonPipelineAppTurnSelection[] = [];
      const models = classifyDaemonPipeline(
        snapshot,
        {
          ...context,
          modelAliases,
          codexPluginCollections: codexCollections,
          inputs: { ...stored.inputs, ...check.replayAt?.inputs },
          env: { ...stored.env, ...check.replayAt?.env },
          onAppTurn: (turn) => {
            appTurns.push(turn);
            needsApp ||=
              (turn.action === 'git-commit-push' &&
                !check.mark.commitHooks &&
                !check.mark.runtimeModels) ||
              !isListedAppTurn(check.mark.appTurns, turn);
          },
          onRuntimeModel: (action): void => {
            unknownClaudeModel ||= runsOnClaudeWorker(action);
          },
          onModelSelection: (selection) => {
            selections.push(selection);
            needsApp ||=
              needsClaudeWorkerFallback(selection) ||
              (selection.action === 'git-commit-push' &&
                !check.mark.commitHooks &&
                !check.mark.runtimeModels) ||
              ((selection.action === 'agent-prompt' ||
                selection.action === 'agent-resume') &&
                !isCodexInLaunchCatalog(selection, launchCatalog));
          },
        },
        {
          ...options,
          modelSteps: 'claude_codex',
          compositeModels: 'resolve',
          commitHooks: check.mark.commitHooks ? 'owner' : 'refuse',
          repositoryActions: check.mark.repositoryActions
            ? 'brokered'
            : 'refuse',
          ...(check.mark.codexPlugins && { codexPlugins: 'owner' as const }),
          ...(check.mark.runtimeModels && { runtimeModels: 'owner' as const }),
          modelProviders: check.mark.modelProviders ? 'owner' : 'refuse',
          modelTurns: check.mark.appTurns ? 'owner' : 'refuse',
        },
      );
      modelReason = (): DaemonControlAppReason =>
        modelAppReason(
          models,
          selections,
          appTurns,
          replay,
          check.mark,
          unknownClaudeModel,
        );
      return models.eligible &&
        !needsApp &&
        !unknownClaudeModel &&
        (check.mark.runtimeModels ||
          !nestsPullRequestStep(snapshot, [...selections, ...appTurns])) &&
        !hasClaudeRecoveryCheckpoint(stored)
        ? models
        : checked;
    },
  );
  let looked: DesktopNodeRuntime | undefined;
  let classification: DaemonPipelineClassification;
  if ('lookup' in walk) {
    looked = await walk.lookup.catch(runtimeRefused);
    classification = walk.complete(looked);
  } else classification = walk.classification;
  let left:
    | {
        readonly target: 'relaunch' | 'app';
        readonly reason: DaemonControlAppReason;
      }
    | undefined;
  if (classification.eligible) {
    if (uncheckedSteps && check.mark.modelSteps)
      left = { target: 'app', reason: 'unchecked_action' };
  } else if (
    classification.reason === 'model_step' ||
    (displacedOnly && classification.reason === 'child_pipeline')
  )
    left = {
      target:
        displacedOnly &&
        (classification.reason === 'child_pipeline' ||
          startsChildren(stored)) &&
        !(
          hasCheckableChildren(stored) &&
          (await staysInCheckout(replay, check.replayAt ?? {}))
        )
          ? 'app'
          : 'relaunch',
      reason:
        classification.reason === 'model_step'
          ? modelReason()
          : 'child_pipeline',
    };
  else
    throw new DaemonWorkerControlRefusedError(
      classification.reason === 'child_pipeline'
        ? 'child_workflows'
        : 'unchecked_step',
    );
  if (checksChildren && left?.target !== 'app') {
    const children = await passingChildren(
      replay,
      runtime,
      check.replayAt ?? {},
      packageOverlay,
      looked,
    );
    if (children) {
      requiresNodeRuntime ||= children.requiresNodeRuntime;
      looked = children.desktopNodeRuntime;
    } else
      left = {
        target: 'app',
        reason: await childAppReason(replay, check.replayAt ?? {}),
      };
  }
  if (requiresNodeRuntime && looked === undefined)
    await getDesktopNodeRuntime().catch(runtimeRefused);
  if (left) return leaveDaemon(check, left.target, left.reason);
  const daemonRepoPath = replayRepoPath(stored, check.replayAt?.repoPath);
  let sameCheckout = daemonRepoPath === repoPath;
  if (daemonRepoPath !== undefined && repoPath !== undefined) {
    const [kept, replayed] = await Promise.all([
      checkoutIdentity(daemonRepoPath),
      checkoutIdentity(repoPath),
    ]);
    sameCheckout = kept === replayed;
  }
  if (!sameCheckout) return leaveDaemon(check, 'relaunch', 'checkout_moved');
  if (requiresNodeRuntime && check.mark.desktopNodeRuntime !== true)
    return leaveDaemon(check, 'relaunch', 'node_runtime');
  return 'daemon';
}
