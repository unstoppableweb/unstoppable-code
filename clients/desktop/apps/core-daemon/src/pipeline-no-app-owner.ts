import { createHash } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import type { RecordedWorkOwnership } from '@canopy/core-runtime/node/agent/host-requests';
import {
  pipelineAgentStepsRefusedError,
  pipelineLaunchRefusedError,
} from '@canopy/core-runtime/node/pipeline';
import {
  emptyPublishReviewOutputs,
  publishReviewOutputs,
  readPipelineAccess,
  type PipelineHostSettlement,
  type PipelineNoAppOwner,
  type PipelineNoAppRun,
} from '@canopy/core-runtime/node/pipeline/host';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { worktreeRowUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import {
  classifyChatScopeProject,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  CoreSidebarGroupAssignResultSchema,
  CoreSidebarGroupListResultSchema,
  CoreWorktreeCreateResultSchema,
  PLAN_GRANTS,
  PlanListResultSchema,
  PlanWriteResultSchema,
  type CanopyCallerDescriptor,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
  type WorkerPipelineOwnerResult,
  type WorkerPipelineWithoutAppRefusalReason,
} from '@canopy/protocol/canopy-core';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  internalWorktreeCreateCall,
  PIPELINE_NO_APP_CALLER,
} from './internal-worktree-create';
import type { ReplySource } from '@canopy/core-runtime/node/chat/reply-wait';
import { hasAgentSteps } from './pipeline-agent-checks';
import { DaemonAgentStepRefusedError } from './pipeline-agent-refusals';
import type { DaemonAgentRuns } from './pipeline-agent-runs';
import type { DaemonAgentSteps } from './pipeline-agent-steps';
import {
  createDaemonNoAppChildren,
  type NoAppChildPorts,
} from './pipeline-no-app-children';
import {
  PipelineNoAppRefusal as Refusal,
  type pairedRunCheck,
} from './pipeline-no-app-refusal';
import type { NoAppChatSend } from './pipeline-no-app-chat-send';
import {
  PUBLISH_REVIEW_STEP,
  type DaemonNoAppReviews,
} from './pipeline-no-app-reviews';
import { answerDaemonReplyWait } from './pipeline-reply-wait';
import { answerWorktreeSetup } from './pipeline-worktree-setup';
import type { DaemonWorktreeSetups } from './worktree-setup';
import { pipelineWorktreeRoot } from './pipeline-launch-roots';
import {
  checkWorktreePresenceInDataRoot,
  readWorkspaceConfigDetailedFromDataRoot,
  readWorkspaceWorktreesFromDataRoot,
} from './telemetry-sync/data-root-readers';

type Dispatcher = Pick<CanopyDispatcher, 'instruction' | 'query'>;
type HostAction = WorkerPipelineHostRequest['request'];
type ActionOf<Name extends HostAction['action']> = Extract<
  HostAction,
  { action: Name }
>;
type FailureReason = Extract<
  WorkerPipelineHostResult,
  { status: 'failure' }
>['failureReason'];

export interface DaemonPipelineNoAppOwnerOptions {
  readonly guardAccess?: PipelineNoAppOwner['guardAccess'];
  readonly dataRoot: string;
  readonly authorityId: string;
  readonly dispatcher: () => Dispatcher | undefined;
  readonly workOwnership: (
    workspaceId: string,
  ) => Promise<RecordedWorkOwnership>;
  readonly canAccess: (owner: WorkspaceContext) => Promise<boolean | undefined>;
  readonly replySource?: () => ReplySource | undefined;
  readonly replyReadMarginMs?: number;
  readonly eligibleOrganization?: (
    id: string,
    cowork: boolean,
  ) => Promise<boolean | undefined>;
  readonly resolveScope: FilesystemScopeResolver;
  readonly setup?: {
    readonly runner: DaemonWorktreeSetups;
    readonly assertAvailable: (
      workspaceId: string,
      worktreeId: string,
    ) => Promise<void>;
  };
  readonly admitsWorktreeCreate: () => boolean;
  readonly agentRuns?: DaemonAgentRuns;
  readonly agentSteps?: DaemonAgentSteps;
  readonly reviews?: DaemonNoAppReviews;
  readonly pairedRefusal?: ReturnType<typeof pairedRunCheck>;
  readonly chatSend?: NoAppChatSend;
  readonly childPorts?: () => NoAppChildPorts | undefined;
}

const APP_ONLY_STEPS: ReadonlySet<string> = new Set([
  'builtin/create-project-entry',
  'builtin/create-bot-entry',
  'builtin/send-agent-message',
  'builtin/browser-actions',
]);

const FOREIGN_PLAN = 'This plan belongs to another workflow run.';
const SETUP_NEEDS_APP =
  'Setup scripts are unavailable on this background service, so no worktree was created. Open the desktop app, or set worktree_setup to skip.';
const BASE_TASK_NEEDS_APP =
  'A worktree is stacked on another task only while the desktop app is connected, so no worktree was created. Open the desktop app, or use base_branch.';

const GROUP_OUTPUTS = {
  group_id: '',
  group_name: '',
  group_created: 'false',
  grouped: 'false',
  not_grouped_reason: '',
};
const EMPTY_GROUP_OUTPUTS = { ...GROUP_OUTPUTS, group_created: '' };

const WORKTREE_OUTPUTS = {
  project_id: '',
  task_id: '',
  workspace_id: '',
  worktree_id: '',
  branch_name: '',
  created_at: '',
  setup_state: '',
  setup_exit_code: '',
  group_id: '',
  group_created: 'false',
  grouped: 'false',
  not_grouped_reason: '',
};

const GROUP_REFUSALS: Readonly<Record<string, string>> = {
  'core.sidebar.groupLimitReached': 'group_limit_reached',
  'core.sidebar.itemNotGroupable': 'item_not_groupable',
  'core.sidebar.groupNotFound': 'group_not_found',
};

function owned(value: WorkerPipelineOwnerResult): PipelineHostSettlement {
  return {
    kind: 'owner',
    settlement: { result: { status: 'owner', value } },
  };
}

function ownerFailure(message: string): PipelineHostSettlement {
  return {
    kind: 'owner',
    settlement: {
      result: { status: 'failure', failureReason: null, message, outputs: {} },
    },
  };
}

function stepSuccess(
  outputs: Record<string, string>,
  path?: string,
): PipelineHostSettlement {
  return {
    kind: 'settled',
    result: { status: 'success', outputs },
    values: {
      pathOutputs:
        path === undefined
          ? {}
          : { path, setup_log_file: '', setup_results_file: '' },
      timeout: 'none',
    },
  };
}

function stepFailure(
  failureReason: FailureReason,
  message: string,
  outputs: Record<string, string>,
): PipelineHostSettlement {
  return {
    kind: 'settled',
    result: {
      status: 'failure',
      failureReason,
      message: message.slice(0, 4096),
      outputs,
    },
    values: { pathOutputs: {}, timeout: 'none' },
  };
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function groupRefusal(error: unknown): string | undefined {
  const code =
    error instanceof CanopyOperationError ? error.payload.code : undefined;
  return code === undefined ? undefined : GROUP_REFUSALS[code];
}

function digest(...parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex');
}

function waitNeedsApp(
  inputs: unknown,
  { replySource }: Pick<DaemonPipelineNoAppOwnerOptions, 'replySource'>,
  isUnknown: (value: unknown) => boolean,
): boolean {
  if (!replySource?.()) return true;
  if (!isRecord(inputs)) return false;
  const { bot_id: bot, project_id: project } = inputs;
  return (
    (typeof bot === 'string' && !isUnknown(bot) && bot.trim() !== '') ||
    (typeof project === 'string' &&
      !isUnknown(project) &&
      classifyChatScopeProject(project.trim()) !== 'workspace')
  );
}

function* actionSteps(
  pipeline: Readonly<Record<string, unknown>>,
): Generator<{ uses: string; inputs: unknown }> {
  const { jobs } = pipeline;
  if (!isRecord(jobs)) return;
  for (const job of Object.values(jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    for (const step of job.steps) {
      if (isRecord(step) && typeof step.uses === 'string')
        yield { uses: step.uses.trim(), inputs: step.with };
    }
  }
}

export function createDaemonPipelineNoAppOwner(
  options: DaemonPipelineNoAppOwnerOptions,
): PipelineNoAppOwner {
  const { dataRoot, childPorts } = options;
  const children =
    childPorts &&
    createDaemonNoAppChildren({
      dataRoot,
      ports: childPorts,
      guardAccess: options.guardAccess,
      hasAgentSteps: (launch) =>
        (options.agentRuns?.hasAgentSteps ?? hasAgentSteps)(launch),
      stepsRefusal,
      withinPairing,
    });

  const identity = {
    ...PIPELINE_NO_APP_CALLER,
    authorityId: options.authorityId,
  } as const;
  const caller = (
    grants: CanopyCallerDescriptor['grants'],
  ): CanopyCallerDescriptor => ({
    ...identity,
    grants,
  });
  const dispatcher = (): Dispatcher => {
    const current = options.dispatcher();
    if (!current) throw new Error('The background service is still starting.');
    return current;
  };

  const admitAgentSteps: NonNullable<
    PipelineNoAppOwner['admitAgentSteps']
  > = async (start, phase, signal) => {
    const { agentRuns, agentSteps, chatSend } = options;
    await chatSend?.admit(start, phase, signal);
    if (!(agentRuns?.hasAgentSteps ?? hasAgentSteps)(start.launch))
      return start;
    if (!agentRuns || !agentSteps)
      throw pipelineAgentStepsRefusedError(
        new DaemonAgentStepRefusedError('step_unsupported').refusal,
        phase,
      );
    const { params, launch, processEnvironment, agentPayer } = start;
    if (phase === 'retained' && !agentPayer) throw pipelineLaunchRefusedError();
    const prepared = await agentRuns.prepare(
      {
        params,
        launch,
        processEnvironment,
        ...(agentPayer && {
          payer: { kind: 'service' as const, ...agentPayer },
        }),
      },
      signal,
    );
    if (prepared.kind === 'refused') {
      const inputIsGone =
        phase === 'retained' && prepared.code === 'model_undecided';
      throw pipelineAgentStepsRefusedError(
        inputIsGone
          ? new DaemonAgentStepRefusedError('model_not_saved').refusal
          : prepared,
        phase,
      );
    }
    return agentSteps.admit(start, prepared);
  };

  async function refusal(
    params: WorkerPipelineExecutionStartParams,
    launch: WorkerPipelineHostLaunch,
    outsideApp: boolean,
    phase: 'start' | 'retained' = 'start',
  ): ReturnType<PipelineNoAppOwner['refusal']> {
    if (
      launch.event !== undefined &&
      params.workspaceId !== null &&
      params.worktreeId !== null
    )
      return 'tracked_plan';
    if (
      launch.providerBinaries !== undefined ||
      launch.parent !== undefined ||
      launch.agentOrigin !== undefined ||
      launch.botModeOrigins !== undefined ||
      launch.childPipelineAuthorizations !== undefined ||
      launch.precommitHooks !== undefined ||
      launch.repositoryActions !== undefined ||
      launch.childFolders !== undefined ||
      launch.pipelineSource !== undefined ||
      launch.pipelinePackage !== undefined
    )
      return 'steps';
    const own = await stepsRefusal(
      params,
      launch.pipeline,
      outsideApp,
      phase,
      undefined,
      {
        executionId: params.executionId,
        mayPostReview: options.reviews?.admits(params, launch) === true,
        maySendToChat: options.chatSend?.mayAdmit(params, launch) === true,
      },
    );
    if (own !== undefined || launch.childWorkflows === undefined) return own;
    if (!children || !outsideApp) return 'steps';
    return phase === 'start'
      ? children.startRefusal(params, launch, outsideApp)
      : undefined;
  }

  async function stepsRefusal(
    params: Pick<WorkerPipelineExecutionStartParams, 'owner' | 'workspaceId'>,
    pipeline: Readonly<Record<string, unknown>>,
    outsideApp: boolean,
    phase: 'start' | 'retained',
    isUnknown: (value: unknown) => boolean = () => false,
    firstWorkflow?: {
      readonly executionId: string;
      readonly mayPostReview: boolean;
      readonly maySendToChat: boolean;
    },
  ): Promise<WorkerPipelineWithoutAppRefusalReason | undefined> {
    const targets = new Set<string>();
    let hasUnknownTarget = false;
    for (const { uses, inputs } of actionSteps(pipeline)) {
      if (
        uses.startsWith('builtin/') &&
        !/^builtin\/[a-z0-9][a-z0-9_-]*$/.test(uses)
      )
        return 'steps';
      if (
        uses === 'builtin/wait-for-agent-reply'
          ? waitNeedsApp(inputs, options, isUnknown)
          : uses === PUBLISH_REVIEW_STEP
            ? firstWorkflow?.mayPostReview !== true
            : APP_ONLY_STEPS.has(uses) &&
              !(
                uses === 'builtin/send-agent-message' &&
                firstWorkflow?.maySendToChat === true
              )
      )
        return 'steps';
      if (!outsideApp) continue;
      if (!uses.startsWith('builtin/')) return 'steps';
      if (uses !== 'builtin/create-worktree') continue;
      if (isUnknown(inputs)) {
        hasUnknownTarget = true;
        continue;
      }
      if (!isRecord(inputs)) return 'steps';
      const project =
        typeof inputs.project_id === 'string' && inputs.project_id.trim()
          ? inputs.project_id
          : inputs.workspace_id;
      if (isUnknown(project)) {
        hasUnknownTarget = true;
        continue;
      }
      if (typeof project !== 'string') return 'steps';
      targets.add(project.trim());
    }
    const owner = parseWorkspaceContext(params.owner);
    if (!owner) return 'owner';
    if (params.workspaceId === null) {
      if (owner.kind !== 'personal') return 'owner';
    } else {
      const recorded = await options.workOwnership(params.workspaceId);
      if (recorded.kind === 'unknown' && recorded.unreadable)
        return 'membership_pending';
      if (
        recorded.kind === 'unknown' ||
        !isSameWorkspaceContext(recorded, owner)
      )
        return 'owner';
    }
    const access = await options.canAccess(owner);
    if (access === undefined) return 'membership_pending';
    if (!access) return 'owner';
    for (const project of targets) {
      const config = await readWorkspaceConfigDetailedFromDataRoot(
        dataRoot,
        project,
      );
      if (config.authority !== 'ok' || config.sourceBacked) return 'steps';
      const target = await options.workOwnership(project);
      if (target.kind === 'unknown' && target.unreadable)
        return 'membership_pending';
      if (target.kind === 'unknown' || !isSameWorkspaceContext(target, owner))
        return 'owner';
      const targetAccess = await options.canAccess(target);
      if (targetAccess === undefined) return 'membership_pending';
      if (!targetAccess) return 'owner';
    }
    if (firstWorkflow)
      await options.reviews?.requireAccount(firstWorkflow.executionId, phase);
    if (
      phase === 'start' &&
      (targets.size > 0 || hasUnknownTarget) &&
      !options.admitsWorktreeCreate()
    )
      return 'steps';
    return undefined;
  }

  async function runPlans(
    scope: { projectId: string; worktreeId: string },
    executionId: string,
  ): Promise<
    { id: string; source: string; content: string; reviewStatus: string }[]
  > {
    const { plans } = PlanListResultSchema.parse(
      await dispatcher().query(
        'core.plan.list',
        { scope },
        { caller: caller([PLAN_GRANTS.read]) },
      ),
    );
    return plans.filter((plan) =>
      plan.linkedExecutionIds.includes(executionId),
    );
  }

  async function createPlan(
    run: PipelineNoAppRun,
    action: ActionOf<'owner.plan.create'>,
  ): Promise<PipelineHostSettlement> {
    const { executionId, workspaceId, worktreeId } = run.identity;
    if (workspaceId === null || worktreeId === null)
      return owned({ kind: 'plan.create', planId: null });
    const scope = { projectId: workspaceId, worktreeId };
    const kept = (await runPlans(scope, executionId)).find(
      (plan) =>
        plan.source === 'pipeline' &&
        (action.initial === true || plan.content === action.content),
    );
    if (kept) return owned({ kind: 'plan.create', planId: kept.id });
    const planId = `plan-${digest(executionId, action.content).slice(0, 32)}`;
    const written: unknown = await dispatcher().instruction(
      'core.plan.create',
      {
        scope,
        planId,
        source: 'pipeline',
        content: action.content,
        reviewStatus: 'approved',
        linkedExecutionId: executionId,
      },
      {
        caller: caller([PLAN_GRANTS.write]),
        metadata: { idempotencyKey: planId },
      },
    );
    const { plan } = PlanWriteResultSchema.parse(written);
    if (!plan) return ownerFailure('The plan could not be saved.');
    return owned({ kind: 'plan.create', planId: plan.id });
  }

  async function updatePlan(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    action: ActionOf<'owner.plan.update'>,
  ): Promise<PipelineHostSettlement> {
    const { executionId, workspaceId, worktreeId } = run.identity;
    if (workspaceId === null || worktreeId === null)
      return ownerFailure(FOREIGN_PLAN);
    const scope = { projectId: workspaceId, worktreeId };
    const { event } = run.launch;
    const started =
      event?.name === 'plan_ready' && event.planId === action.planId;
    const held = (await runPlans(scope, executionId)).find(
      (plan) => plan.id === action.planId,
    );
    if (!started && !held) return ownerFailure(FOREIGN_PLAN);
    if (
      held &&
      (action.content === undefined || action.content === held.content) &&
      (!action.approve || held.reviewStatus === 'approved')
    )
      return owned({ kind: 'plan.update' });
    await dispatcher().instruction(
      'core.plan.update',
      {
        scope,
        planId: action.planId,
        linkedExecutionId: executionId,
        ...(action.content !== undefined && { content: action.content }),
        ...(action.approve && {
          source: 'pipeline' as const,
          reviewStatus: 'approved' as const,
          approvedAt: new Date().toISOString(),
          dismissedAt: null,
        }),
      },
      {
        caller: caller([PLAN_GRANTS.write]),
        metadata: { idempotencyKey: digest('plan', request.requestId) },
      },
    );
    return owned({ kind: 'plan.update' });
  }

  async function authorizeProject(
    projectId: string,
    runOwner: WorkerPipelineHostRequest['owner'],
    signal: AbortSignal,
    retry: boolean,
    taskId?: string,
    beforeFinish?: () => Promise<void>,
  ): Promise<() => { cowork: boolean; sourceBacked: boolean } | undefined> {
    let cowork = false;
    let sourceBacked = false;
    const check = async (): Promise<void> => {
      const project = await resolveProject(projectId, runOwner);
      cowork = project.cowork;
      sourceBacked = project.sourceBacked;
      if (taskId !== undefined) {
        const presence = await taskPresence(projectId, taskId);
        if (presence === 'unknown')
          throw new Error(
            `Tasks for project \`${projectId}\` couldn't be read`,
          );
        if (presence === 'missing')
          throw new Refusal(
            'not_found',
            `Task \`${taskId}\` isn't in project \`${projectId}\``,
          );
      }
      await project.authorize();
      if (beforeFinish) await beforeFinish();
    };
    const finish = await readPipelineAccess(
      options.guardAccess,
      signal,
      check,
      () => uncheckedProject(projectId),
      retry,
    );
    return () => {
      if (!finish()) return undefined;
      signal.throwIfAborted();
      return { cowork, sourceBacked };
    };
  }

  function uncheckedProject(projectId: string): Refusal {
    return new Refusal(
      'owner_context_unavailable',
      `Project \`${projectId}\` can't be checked right now. Try again.`,
    );
  }

  async function resolveProject(
    projectId: string,
    runOwner: WorkerPipelineHostRequest['owner'],
  ): Promise<{
    cowork: boolean;
    sourceBacked: boolean;
    authorize: () => Promise<void>;
  }> {
    const hidden = (): Refusal =>
      new Refusal(
        'not_found',
        `Project \`${projectId}\` isn't available to this pipeline`,
      );
    const unchecked = (): Refusal => uncheckedProject(projectId);
    if (
      isBotProjectId(projectId) ||
      projectId === PIPELINE_EDITOR_PROJECT_ID ||
      projectId === W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID
    )
      throw hidden();
    let unreadable = false;
    const config = await readWorkspaceConfigDetailedFromDataRoot(
      dataRoot,
      projectId,
      () => {
        unreadable = true;
      },
    );
    if (unreadable || config.authority === 'unreadable') throw unchecked();
    if (config.authority !== 'ok' || !config.type) throw hidden();
    return {
      cowork: config.type === 'cowork',
      sourceBacked: config.sourceBacked === true,
      authorize: async (): Promise<void> => {
        const owner =
          runOwner === null ? null : parseWorkspaceContext(runOwner);
        if (!owner || config.ownerMalformed) throw unchecked();
        const saved: WorkspaceContext = config.owner
          ? {
              kind: 'organization',
              organizationId: config.owner.organizationId,
            }
          : { kind: 'personal' };
        if (
          saved.kind === 'organization' &&
          !isSameWorkspaceContext(owner, saved)
        )
          throw hidden();
        const work = await options.workOwnership(projectId);
        if (work.kind === 'unknown') throw unchecked();
        if (!isSameWorkspaceContext(work, owner)) throw hidden();
        const access = await options.canAccess(work);
        if (access === undefined) throw unchecked();
        if (!access) throw hidden();
      },
    };
  }

  async function taskPresence(
    projectId: string,
    taskId: string,
  ): Promise<'exists' | 'missing' | 'unknown'> {
    const presence = await checkWorktreePresenceInDataRoot(
      dataRoot,
      projectId,
      taskId,
    );
    if (presence !== 'missing') return presence;
    const rows = await readWorkspaceWorktreesFromDataRoot(dataRoot, projectId);
    return rows.some(
      ({ uuid: id, createdAt }) =>
        worktreeRowUuid(projectId, { id, createdAt }) === taskId,
    )
      ? 'exists'
      : 'missing';
  }

  async function assignGroup(
    projectId: string,
    taskId: string,
    target: Pick<
      Extract<ActionOf<'move-to-group'>['target'], { kind: 'name' }>,
      'name' | 'color'
    >,
    requestId: string,
  ): Promise<Record<string, string>> {
    const assigned: unknown = await dispatcher().instruction(
      'core.sidebar.group.assign',
      {
        scope: { workspaceId: projectId },
        itemId: taskId,
        name: target.name,
        ...(target.color !== undefined && { color: target.color }),
      },
      {
        caller: caller(['core.sidebar.write']),
        metadata: { idempotencyKey: digest('group', requestId) },
      },
    );
    const { group, created } =
      CoreSidebarGroupAssignResultSchema.parse(assigned);
    return {
      group_id: group.id,
      group_name: group.name,
      group_created: String(created),
      grouped: 'true',
      not_grouped_reason: '',
    };
  }

  async function moveToGroup(
    request: WorkerPipelineHostRequest,
    action: ActionOf<'move-to-group'>,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | undefined> {
    const { task, target } = action;
    if (task.kind !== 'project') return undefined;
    const { projectId, taskId } = task;
    for (let retry = false; ; retry = true) {
      const authorize = await authorizeProject(
        projectId,
        request.owner,
        signal,
        retry,
        taskId,
      );
      if (authorize()) break;
    }
    try {
      if (target.kind === 'name')
        return stepSuccess(
          await assignGroup(projectId, taskId, target, request.requestId),
        );
      const scope = { workspaceId: projectId };
      const groupId = target.kind === 'id' ? target.groupId : null;
      await dispatcher().instruction(
        'core.sidebar.group.item.move',
        { scope, itemId: taskId, groupId },
        {
          caller: caller(['core.sidebar.write']),
          metadata: { idempotencyKey: digest('group', request.requestId) },
        },
      );
      if (groupId === null)
        return stepSuccess({ ...GROUP_OUTPUTS, not_grouped_reason: 'removed' });
      const { groups } = CoreSidebarGroupListResultSchema.parse(
        await dispatcher().query(
          'core.sidebar.group.list',
          { scope },
          { caller: caller(['core.sidebar.read']) },
        ),
      );
      return stepSuccess({
        ...GROUP_OUTPUTS,
        group_id: groupId,
        group_name: groups.find(({ id }) => id === groupId)?.name ?? '',
        grouped: 'true',
      });
    } catch (error) {
      const reason = groupRefusal(error);
      if (reason === undefined) throw error;
      return stepSuccess({ ...GROUP_OUTPUTS, not_grouped_reason: reason });
    }
  }

  async function checkoutPath(
    runOwner: WorkerPipelineHostRequest['owner'],
    workspaceId: string,
    worktreeId: string,
  ): Promise<string> {
    const owner = runOwner === null ? null : parseWorkspaceContext(runOwner);
    const scope = {
      workspaceId,
      worktreeId,
      ...(owner?.kind === 'organization' && {
        organizationId: owner.organizationId,
      }),
    };
    try {
      return await pipelineWorktreeRoot(
        await readFilesystemScope(
          scope,
          await options.resolveScope(scope, 'roots'),
          'roots',
        ),
      );
    } catch {
      return '';
    }
  }

  async function checkCreate(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    projectId: string,
    signal: AbortSignal,
    worktreeId?: string,
  ): Promise<void> {
    const checkSetup = async (): Promise<void> => {
      if (!options.setup || worktreeId === undefined)
        throw new Refusal('unsupported_action', SETUP_NEEDS_APP);
      await withinPairing(run, projectId);
      await options.setup.assertAvailable(projectId, worktreeId);
    };
    if (worktreeId === undefined) await withinPairing(run, projectId);
    for (let retry = false; ; retry = true) {
      const authorize = await authorizeProject(
        projectId,
        request.owner,
        signal,
        retry,
        worktreeId,
        worktreeId === undefined ? undefined : checkSetup,
      );
      const project = authorize();
      if (!project) continue;
      if (project.cowork)
        throw new Refusal(
          'unsupported_action',
          `Project \`${projectId}\` doesn't support worktrees. Use create-project-entry.`,
        );
      if (project.sourceBacked)
        throw new Refusal(
          'unsupported_action',
          'Creating a worktree in a project with a source repository needs the desktop app.',
        );
      break;
    }
  }

  async function createWorktree(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    action: ActionOf<'create-worktree'>,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement> {
    const { projectId, branch } = action;
    await checkCreate(run, request, projectId, signal);
    if (action.baseTaskId !== undefined)
      throw new Refusal('unsupported_action', BASE_TASK_NEEDS_APP);
    signal.throwIfAborted();
    const projectOutputs = {
      ...WORKTREE_OUTPUTS,
      project_id: projectId,
      workspace_id: projectId,
    };
    const worktree = {
      workspaceId: projectId,
      ...(branch.kind === 'new' && { branch: branch.name }),
      ...(branch.kind === 'existing' && { existingBranch: branch.name }),
      ...(action.baseBranch !== undefined && {
        baseBranch: action.baseBranch,
      }),
    };
    if (action.setup !== 'skip') {
      const { setup } = options;
      if (!setup || !options.pairedRefusal)
        throw new Refusal('unsupported_action', SETUP_NEEDS_APP);
      if (run.identity.owner !== request.owner)
        throw uncheckedProject(projectId);
      return answerWorktreeSetup({
        dataRoot,
        request,
        worktree,
        signal,
        setups: setup.runner,
        wait: action.setup === 'run_and_wait',
        authorize: (current, id) =>
          checkCreate(run, request, projectId, current, id),
        describe: (id, name) =>
          describeWorktree(run, request, action, signal, id, name),
      });
    }
    const call = internalWorktreeCreateCall(
      identity,
      worktree,
      digest('worktree', request.requestId),
    );
    let reply: unknown;
    try {
      reply = await dispatcher().instruction(
        'core.worktree.create',
        call.params,
        call.options,
      );
    } catch (error) {
      if (!(error instanceof CanopyOperationError)) throw error;
      const { kind } = error.payload;
      const reason: FailureReason =
        kind === 'invalid_argument'
          ? 'validation_failed'
          : kind === 'capability_unavailable'
            ? 'unsupported_action'
            : 'target_not_ready';
      return stepFailure(
        reason,
        errorText(error, 'The worktree could not be created.'),
        projectOutputs,
      );
    }
    const created = CoreWorktreeCreateResultSchema.parse(reply);
    const { worktreeId } = created;
    if (worktreeId === undefined)
      return stepFailure(
        'target_not_ready',
        `Task creation in project \`${projectId}\` didn't finish; check the project`,
        projectOutputs,
      );
    const { outputs, path } = await describeWorktree(
      run,
      request,
      action,
      signal,
      worktreeId,
      created.branchName,
    );
    return stepSuccess({ ...outputs, setup_state: 'skipped' }, path);
  }

  async function describeWorktree(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    action: ActionOf<'create-worktree'>,
    signal: AbortSignal,
    worktreeId: string,
    branchName?: string,
  ): Promise<{ outputs: Record<string, string>; path: string }> {
    const { projectId } = action;
    const row = (
      await readWorkspaceWorktreesFromDataRoot(dataRoot, projectId)
    ).find(({ uuid }) => uuid === worktreeId);
    const path = await checkoutPath(request.owner, projectId, worktreeId);
    let group: Record<string, string> = {};
    if (action.group !== undefined)
      try {
        if (action.setup !== 'skip') await withinPairing(run, projectId);
        for (let retry = false; ; retry = true) {
          const checkGroup = await authorizeProject(
            projectId,
            request.owner,
            signal,
            retry,
          );
          if (checkGroup()) break;
        }
        const { group_name: _name, ...assigned } = await assignGroup(
          projectId,
          worktreeId,
          { name: action.group },
          request.requestId,
        );
        void _name;
        group = assigned;
      } catch (error) {
        group = {
          not_grouped_reason: groupRefusal(error) ?? 'group_assignment_failed',
        };
      }
    return {
      outputs: {
        ...WORKTREE_OUTPUTS,
        project_id: projectId,
        workspace_id: projectId,
        task_id: worktreeId,
        worktree_id: worktreeId,
        branch_name: branchName ?? row?.branchName ?? '',
        created_at: row?.createdAt ?? '',
        ...group,
      },
      path,
    };
  }

  async function withinPairing(
    run: PipelineNoAppRun,
    projectId: string,
  ): Promise<void> {
    const refused = await options.pairedRefusal?.(
      run.identity.executionId,
      projectId,
    );
    if (refused) throw new Refusal(refused.reason, refused.message);
  }

  async function publishReview(
    reviews: DaemonNoAppReviews,
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    action: ActionOf<'github-publish-review'>,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement> {
    const { workspaceId } = run.identity;
    if (workspaceId !== null) {
      await withinPairing(run, workspaceId);
      for (let retry = false; ; retry = true) {
        const authorize = await authorizeProject(
          workspaceId,
          request.owner,
          signal,
          retry,
        );
        if (authorize()) break;
      }
    }
    return stepSuccess(
      publishReviewOutputs(await reviews.publish(run, request, action, signal)),
    );
  }

  async function step(
    outputs: Record<string, string>,
    signal: AbortSignal,
    run: () => Promise<PipelineHostSettlement | undefined>,
  ): Promise<PipelineHostSettlement | undefined> {
    try {
      return await run();
    } catch (error) {
      if (signal.aborted) throw error;
      return stepFailure(
        error instanceof Refusal ? error.reason : null,
        errorText(error, 'The background service could not finish this step.'),
        outputs,
      );
    }
  }

  async function plan(
    run: () => Promise<PipelineHostSettlement>,
  ): Promise<PipelineHostSettlement> {
    try {
      return await run();
    } catch (error) {
      return ownerFailure(errorText(error, 'The plan could not be saved.'));
    }
  }

  return {
    guardAccess: options.guardAccess,
    refusal,
    admitAgentSteps: async (start, phase, signal) => {
      const keepAccount = await options.reviews?.admit(start, phase);
      const admitted = await admitAgentSteps(start, phase, signal);
      return keepAccount ? keepAccount(admitted) : admitted;
    },
    endRun: (executionId) => {
      children?.endRun(executionId);
      options.agentSteps?.forget(executionId);
      options.reviews?.forget(executionId);
      options.chatSend?.forget(executionId);
    },
    answer: async (run, request, signal) => {
      const action = request.request;
      const { executionId } = run.identity;
      if (action.action === 'owner.pipeline.childWorkflow')
        return run.startedWithoutApp
          ? children?.answer(run, request, action.question, signal)
          : undefined;
      if (
        (request.executionId !== executionId &&
          !children?.admitted(executionId, request.executionId)) ||
        request.childExecutionId !== null
      )
        return undefined;
      switch (action.action) {
        case 'owner.plan.create':
          if (!run.startedWithoutApp) return undefined;
          return plan(() => createPlan(run, action));
        case 'owner.plan.update':
          if (!run.startedWithoutApp) return undefined;
          return plan(() => updatePlan(run, request, action));
        case 'move-to-group':
          return step(EMPTY_GROUP_OUTPUTS, signal, async () => {
            if (action.task.kind === 'project')
              await withinPairing(run, action.task.projectId);
            return moveToGroup(request, action, signal);
          });
        case 'send-agent-message': {
          if (!run.startedWithoutApp || request.executionId !== executionId)
            return undefined;
          const sent = await options.chatSend?.send(
            run,
            request,
            action,
            signal,
            async (projectId, taskId) => {
              await withinPairing(run, projectId);
              for (let retry = false; ; retry = true) {
                const authorize = await authorizeProject(
                  projectId,
                  request.owner,
                  signal,
                  retry,
                  taskId,
                );
                if (authorize()) return;
              }
            },
          );
          if (!sent) return undefined;
          return sent.ok
            ? stepSuccess(sent.outputs)
            : stepFailure(sent.reason, sent.message, sent.outputs);
        }
        case 'wait-for-agent-reply':
          if (!run.startedWithoutApp) return undefined;
          return answerDaemonReplyWait(
            options,
            run,
            request,
            action,
            signal,
            (projectId) => withinPairing(run, projectId),
          );
        case 'create-worktree':
          if (!run.startedWithoutApp) return undefined;
          return step(WORKTREE_OUTPUTS, signal, () =>
            createWorktree(run, request, action, signal),
          );
        case 'github-publish-review': {
          const { reviews } = options;
          if (
            !run.startedWithoutApp ||
            !reviews ||
            request.executionId !== executionId
          )
            return undefined;
          return step(emptyPublishReviewOutputs(), signal, () =>
            publishReview(reviews, run, request, action, signal),
          );
        }
        default: {
          const value = await options.agentSteps?.answer(run, request, signal);
          return value && owned(value);
        }
      }
    },
  };
}
