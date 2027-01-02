import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { liveNonDaemonPeers } from '@canopy/core-runtime/node/automation/occurrences';
import {
  C0_SCHEDULE_CAPABILITIES,
  isPersonalContext,
  scheduleRecordKind,
} from '@canopy/core-runtime/node/automation/supported-kind';
import {
  GitRepositoryReadError,
  type GitRepositoryReader,
} from '@canopy/core-runtime/node/git';
import { recordedHookPause } from '@canopy/core-runtime/node/initiated-work/hook-firing';
import type {
  DaemonHookPipelineRunner,
  DaemonHookPipelineStart,
  DaemonHookPipelineWork,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import { DaemonHookSourceRepoNotFoundError } from '@canopy/core-runtime/node/initiated-work/daemon-hook-sources';
import {
  resolveLayeredHookSources,
  type CoreHookSourceHost,
} from '@canopy/core-runtime/node/initiated-work/hook-sources';
import {
  getProjectPipelineId,
  loadProjectPipelineWithinBounds,
} from '@canopy/core-runtime/node/pipeline/project/discovery';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeIdOfRow,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { gitReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import type { HookAction } from '@canopy/core-runtime/node/workspace/workspace-config-types';
import { readWorktreeBaseBranchFromDataRoot } from '@canopy/core-runtime/node/worktree/base-branch-read';
import type { DaemonScheduleUnsupportedReason } from '@canopy/protocol/automations';
import {
  InitiatedWorkHookOriginContextSchema,
  MUTATION_FENCE_HOLDS,
  isHookKeyPaused,
  type CoreHookSourceTarget,
  type HookRunCause,
  type InitiatedWorkHookOriginContext,
  type MutationFenceHold,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  buildUnattendedWorkflowLaunch,
  onceEach,
  readScheduleRecordFacts,
  stepsFacts,
  workflowRunFacts,
  type UnattendedLaunchPorts,
} from './automation-unattended-launch';
import { hasReviewStep, withoutReviewSteps } from './pipeline-no-app-reviews';
import type {
  DaemonUnattendedPipelinePort,
  DaemonUnattendedStart,
} from './pipelines';

const PROJECT_REPO_STORAGE_KEY = 'project-root';
const GIT_READ_TIMEOUT_MS = 30_000;
const MODEL_STEPS =
  "This workflow has steps that use a model, which the background service can't run on its own login. Open the desktop app to run it.";
const NEEDS_APP =
  "The background service can't run this workflow on its own. Open the desktop app to run it.";
const ORGANIZATION =
  "The background service can't run an organization's workflow on its own. Open the desktop app to run it.";
const WORKFLOW_UNREAD = "Couldn't read this workflow. Trying again.";
const WORKTREE_UNREAD = "Couldn't read this worktree. Trying again.";
const HOOKS_UNREAD = "Couldn't read the hook settings. Trying again.";
const PAUSES_UNREAD =
  "Couldn't read this worktree's paused hooks. Trying again.";
const HOOK_MISSING =
  "This hook isn't in the worktree's settings right now. The workflow starts if the hook comes back.";
const HOOK_CHANGED =
  "This hook's action changed. The workflow starts if the action changes back.";
const HOOK_REPO_MISSING =
  "This hook's repository isn't in the project right now. The workflow starts if it comes back.";
const HOOK_PAUSED = 'This hook is paused in this worktree.';
const WORKTREE_HELD =
  'Waiting for another change to this project to finish, such as a Split PR or a worktree being removed.';
const PULL_REQUEST =
  "This worktree isn't tracking the pull request this hook ran for.";
const ENVIRONMENT =
  "The background service couldn't prepare this workflow's environment. If it uses saved secrets, open the desktop app to run it.";
const BASE_BRANCH =
  "The background service couldn't work out this worktree's base branch, which the workflow may use. Open the desktop app to run it.";
const APP_SETTINGS =
  'This workflow uses settings that only the desktop app gives it. Open the desktop app to run it.';

type WorkflowContent = NonNullable<
  ReturnType<UnattendedLaunchPorts['userPipeline']>
>['content'];
type Refusal = Extract<DaemonHookPipelineStart, { status: 'waiting' }>;
type Prepared =
  | { readonly status: 'ready'; readonly start: DaemonUnattendedStart }
  | Refusal;

const NO_PLACE = 'Waiting for other workflows to finish.';

const waiting = (reason: string): Refusal => ({ status: 'waiting', reason });

function member(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

function unsupported(reason: DaemonScheduleUnsupportedReason): Refusal {
  if (reason === 'model_steps') return waiting(MODEL_STEPS);
  if (reason === 'organization') return waiting(ORGANIZATION);
  if (reason === 'unreadable') return waiting(WORKFLOW_UNREAD);
  return waiting(NEEDS_APP);
}

export interface DaemonHookPipelineRunnerOptions {
  readonly ports: UnattendedLaunchPorts;
  readonly pipelines: DaemonUnattendedPipelinePort;
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly ownerSubscribed: () => boolean;
  readonly hookSources: CoreHookSourceHost<HookAction>;
  readonly workspaceHeld: (
    workspaceId: string,
    hold: MutationFenceHold,
  ) => boolean;
  readonly platform: NodeJS.Platform;
  readonly envPrefixes: readonly string[];
  readonly projectConfigDirNames: readonly string[];
  readonly runCause?: (runOperationId: string) => Promise<HookRunCause | null>;
}

export function createDaemonHookPipelineRunner(
  options: DaemonHookPipelineRunnerOptions,
): DaemonHookPipelineRunner {
  const { pipelines, hookSources, git, envPrefixes } = options;
  const { dataRoot } = options.ports;
  const appOnlyVariables = new RegExp(
    [
      ...envPrefixes.map((prefix) => `${prefix}_PREF_`),
      'CANOPY_GIT_EXECUTABLE',
    ].join('|'),
    'i',
  );
  const projectPipelinesDirCandidates = (root: string): string[] =>
    options.projectConfigDirNames.map((name) => join(root, name, 'pipelines'));
  const worktrees = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).worktrees((row) => row);
  const repoRoot = gitReferenceRepoRoot(git, GIT_READ_TIMEOUT_MS);

  const configuredAction = async (
    context: InitiatedWorkHookOriginContext,
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    actionIndex: number,
  ): Promise<HookAction | Refusal> => {
    let target: CoreHookSourceTarget;
    if (context.target === 'workspace-repo') {
      if (context.repoId === undefined) return waiting(HOOKS_UNREAD);
      target = { kind: context.target, ...scope, repoId: context.repoId };
    } else target = { kind: context.target, ...scope };
    try {
      const { layers, bindLocalHooks } = await hookSources.readLayers(target);
      const hooks = await resolveLayeredHookSources(layers, bindLocalHooks);
      const actions = hooks[context.triggerName]?.actions;
      if (!actions || actions.length === 0) return waiting(HOOK_MISSING);
      return actions[actionIndex] ?? waiting(HOOK_CHANGED);
    } catch (error) {
      return error instanceof DaemonHookSourceRepoNotFoundError
        ? waiting(HOOK_REPO_MISSING)
        : waiting(HOOKS_UNREAD);
    }
  };

  const pauseRefusal = async (
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    hookKey: string,
  ): Promise<Refusal | null> => {
    const read = await worktrees.read(scope.workspaceId).catch(() => null);
    const row =
      read?.authority === 'ok'
        ? read.worktrees.find(
            (entry) => worktreeIdOfRow(entry) === scope.worktreeId,
          )
        : undefined;
    const paused = member(row, 'pausedHookKeys') ?? [];
    if (
      !row ||
      !Array.isArray(paused) ||
      !paused.every((key): key is string => typeof key === 'string')
    )
      return waiting(PAUSES_UNREAD);
    return isHookKeyPaused(new Set(paused), hookKey)
      ? waiting(HOOK_PAUSED)
      : null;
  };

  const tracksPullRequest = async (
    { target, repoId, pullRequest }: InitiatedWorkHookOriginContext,
    scope: { readonly workspaceId: string; readonly worktreeId: string },
  ): Promise<boolean> => {
    if (!pullRequest) return true;
    const currentSnapshotPath = join(
      dataRoot,
      'workspaces',
      scope.workspaceId,
      'worktree-data',
      worktreeStorageKey(scope.workspaceId, scope.worktreeId),
      'github-pr',
      target === 'project'
        ? PROJECT_REPO_STORAGE_KEY
        : (repoId ?? WORKSPACE_ROOT_REPO_ID),
      'current.json',
    );
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(await readFile(currentSnapshotPath, 'utf8'));
    } catch {
      return false;
    }
    const repository = member(member(snapshot, 'repository'), 'fullName');
    return (
      member(member(snapshot, 'pr'), 'number') === pullRequest.number &&
      typeof repository === 'string' &&
      repository.toLowerCase() === pullRequest.repository.toLowerCase()
    );
  };

  const onOrigin = async (
    branch: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    try {
      await git.read(
        {
          kind: 'ref-object',
          ref: `refs/remotes/origin/${branch}`,
          isolated: true,
        },
        cwd,
        {
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(GIT_READ_TIMEOUT_MS),
          ]),
          environment: undefined,
        },
      );
      return true;
    } catch (error) {
      if (error instanceof GitRepositoryReadError && error.exitCode === 1)
        return false;
      throw error;
    }
  };

  const baseBranchVariables = async (
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    cwd: string,
    signal: AbortSignal,
  ): Promise<Record<string, string> | null> => {
    try {
      const { resolvedTrackedBranch: branch } =
        await readWorktreeBaseBranchFromDataRoot(
          dataRoot,
          scope.workspaceId,
          scope.worktreeId,
        );
      if (branch === null) return null;
      const repoId = basename(await repoRoot(cwd, signal));
      const exists = String(await onOrigin(branch, cwd, signal));
      const variables: Record<string, string> = {};
      for (const [name, value] of [
        ['BASE_BRANCH', branch],
        ['BASE_BRANCH_EXISTS_IN_REMOTE', exists],
        ['BASE_BRANCH_BY_REPO', JSON.stringify({ [repoId]: branch })],
        [
          'BASE_BRANCH_EXISTS_IN_REMOTE_BY_REPO',
          JSON.stringify({ [repoId]: exists }),
        ],
      ])
        for (const prefix of envPrefixes)
          variables[`${prefix}_${name}`] = value;
      return variables;
    } catch {
      return null;
    }
  };

  const mayPostReview = async (
    content: WorkflowContent,
    runOperationId: string,
  ): Promise<boolean> =>
    hasReviewStep(content) &&
    (await options.runCause?.(runOperationId).catch(() => null))?.kind ===
      'pullRequestEvent';

  const projectWorkflow = async (
    cwd: string,
    id: string,
    pipelineId: string,
  ): Promise<
    { readonly content: WorkflowContent; readonly file: string } | Refusal
  > => {
    const relative = id.replace(/\\/g, '/');
    if (getProjectPipelineId(relative) !== pipelineId)
      return waiting(WORKFLOW_UNREAD);
    for (const directory of projectPipelinesDirCandidates(cwd)) {
      const file = resolve(directory, relative);
      try {
        const content = await loadProjectPipelineWithinBounds(
          {
            projectPipelinesDirCandidates,
            defaultShell: () =>
              options.platform === 'win32' ? 'powershell' : 'bash',
          },
          cwd,
          file,
        );
        return { content, file };
      } catch (error) {
        if (member(error, 'code') !== 'ENOENT') break;
      }
    }
    return waiting(WORKFLOW_UNREAD);
  };

  const prepare = async (
    { operation, actionIndex, pipeline }: DaemonHookPipelineWork,
    signal: AbortSignal,
  ): Promise<Prepared> => {
    const ports = onceEach(options.ports);
    const context = InitiatedWorkHookOriginContextSchema.safeParse(
      operation.origin.context,
    );
    const { workspaceId } = operation.scope;
    if (
      !context.success ||
      workspaceId === undefined ||
      operation.scope.worktreeId === undefined
    )
      return waiting(HOOKS_UNREAD);
    if (MUTATION_FENCE_HOLDS.some((h) => options.workspaceHeld(workspaceId, h)))
      return waiting(WORKTREE_HELD);
    const task = await ports.task(workspaceId, operation.scope.worktreeId);
    if (task === null || task === 'missing') return waiting(WORKTREE_UNREAD);
    if (task === 'standalone' || task.workEntry) return waiting(NEEDS_APP);
    if (
      !isPersonalContext(task.owner) ||
      context.data.projectOwner.kind === 'organization'
    )
      return waiting(ORGANIZATION);
    if (context.data.projectOwner.kind !== 'personal')
      return waiting(NEEDS_APP);
    const scope = { workspaceId, worktreeId: task.worktreeId };
    const action = await configuredAction(context.data, scope, actionIndex);
    if ('status' in action) return action;
    const { source, id, executionContext } = pipeline.action;
    if (
      action.type !== 'pipeline' ||
      action.source !== source ||
      action.id !== id
    )
      return waiting(HOOK_CHANGED);
    if (
      [executionContext, action.executionContext].some(
        (owner) => owner !== undefined && !isPersonalContext(owner),
      )
    )
      return waiting(ORGANIZATION);
    if (recordedHookPause(context.data) === 'enforce') {
      const paused = await pauseRefusal(scope, operation.origin.sourceId);
      if (paused) return paused;
    }
    if (!(await tracksPullRequest(context.data, scope)))
      return waiting(PULL_REQUEST);
    const cwd = join(task.cwd, ...pipeline.location.path.split('/'));
    const { pipelineId, inputs } = pipeline;
    const runOperationId = pipeline.identity.operationId;
    let content: WorkflowContent;
    let file: string | undefined;
    let postsReview: boolean;
    if (source === 'local') {
      const activity = {
        id: `hook:${operation.operationId}`,
        name: pipeline.pipelineName,
        schedule: { kind: 'one_time', runAt: pipeline.enqueuedAt },
        action: {
          type: 'worktree_pipeline',
          pipelineSource: 'user',
          pipelineId,
          workspaceId,
          target: { kind: 'task', taskId: task.worktreeId },
          ...(inputs && { inputs }),
        },
      };
      let saved: ReturnType<typeof ports.userPipeline> = null;
      try {
        saved = ports.userPipeline(pipelineId);
      } catch {
        return waiting(WORKFLOW_UNREAD);
      }
      postsReview =
        saved !== null && (await mayPostReview(saved.content, runOperationId));
      const kind = scheduleRecordKind(
        activity,
        await readScheduleRecordFacts(
          activity,
          [activity],
          saved !== null && postsReview
            ? {
                ...ports,
                userPipeline: (): typeof saved => ({
                  ...saved,
                  content: withoutReviewSteps(saved.content),
                }),
              }
            : ports,
          C0_SCHEDULE_CAPABILITIES,
        ),
        C0_SCHEDULE_CAPABILITIES,
      );
      if (!kind.supported) return unsupported(kind.reason);
      const installs = await ports.holds.openInstalls();
      const stored = ports.userPipeline(pipelineId);
      if (!installs || installs.has(pipelineId) || !stored)
        return waiting(WORKFLOW_UNREAD);
      content = stored.content;
    } else if (source === 'project') {
      const loaded = await projectWorkflow(cwd, id, pipelineId);
      if ('status' in loaded) return loaded;
      ({ content, file } = loaded);
      const { runEvent, admits } = workflowRunFacts(content);
      if (
        runEvent !== 'dispatch' ||
        !admits.worktree ||
        Reflect.get(content, 'assets') !== undefined
      )
        return waiting(NEEDS_APP);
      postsReview = await mayPostReview(content, runOperationId);
      const steps = stepsFacts(
        postsReview ? withoutReviewSteps(content) : content,
        await ports.bundledActionsDir(),
      );
      if (!steps.eligible) return unsupported(steps.reason);
      if (steps.needsNode) return waiting(NEEDS_APP);
    } else return waiting(NEEDS_APP);
    if (appOnlyVariables.test(JSON.stringify([content, inputs])))
      return waiting(APP_SETTINGS);
    const env = await baseBranchVariables(scope, cwd, signal);
    if (!env) return waiting(BASE_BRANCH);
    const start = await buildUnattendedWorkflowLaunch(
      {
        pipelineId,
        pipeline: content,
        ...(file !== undefined && { file }),
        runScope: 'worktree',
        cwd,
        task: scope,
        ...(inputs && { inputs }),
        env,
        ownerBound: postsReview,
        initiationSource: 'hook',
        initiator: { kind: 'hook' },
      },
      pipeline.executionId,
      ports,
      signal,
    );
    return start ? { status: 'ready', start } : waiting(ENVIRONMENT);
  };

  let waitsForPlace = false;
  return {
    appGone: async () =>
      !options.ownerSubscribed() &&
      liveNonDaemonPeers(await options.ports.schedulePeers().catch(() => null))
        .length === 0,
    busy: () => pipelines.busy(),
    onIdle: (listener) => pipelines.onIdle(listener),
    onPlaceFree: (listener) =>
      pipelines.onPlaceFree(() => {
        if (!waitsForPlace) return;
        waitsForPlace = false;
        listener();
      }),
    hasState: async (executionId) =>
      (await pipelines.state(executionId)) !== null,
    async start(work, signal) {
      const prepared = await prepare(work, signal);
      if (prepared.status !== 'ready') return prepared;
      const leavePlace = await pipelines.reservePlace(
        prepared.start.params.executionId,
      );
      if (!leavePlace) {
        waitsForPlace = true;
        return waiting(NO_PLACE);
      }
      try {
        await pipelines.start(prepared.start, signal, async () => {
          const again = await prepare(work, signal);
          return (
            again.status === 'ready' &&
            isDeepStrictEqual(again.start, prepared.start)
          );
        });
      } finally {
        leavePlace();
      }
      return { status: 'started' };
    },
  };
}
