import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { botTargetName } from '@canopy/protocol/ui-labels';
import type {
  AppAdvisorWatcherSummary,
  AutomationAction,
  AutomationFailureReason,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import type { ExecutionSummary } from '@canopy/execution-engine/types/pipeline';
import {
  AUTOMATION_HOST_UNAVAILABLE_SKIP_MESSAGE,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import { compactPipelineStatusReasonLabel } from '@canopy/ui-shared/lib';
import { parseBotModeStepBlock } from '@canopy/protocol/bots/bot-mode-step-block';
import { botModeBlockCanReview, botModeLabel } from '@canopy/ui-app/bots';
import {
  NO_PROJECT_LABEL,
  cloudWorkflowRunRow,
  isListedCloudRun,
  normalizeAutomationRunStatus,
  sortWorkflowRunRows,
  workflowRunStarterOf,
  workflowRunStatusFromPipeline,
  workflowRunStatusFromWatcher,
  type WorkflowAutomationRunRow,
  type WorkflowPipelineRunRow,
  type WorkflowRunAction,
  type WorkflowRunResult,
  type WorkflowRunRow,
  type WorkflowRunStarter,
  type WorkflowRunStatus,
  type WorkflowWatcherRunRow,
  type WorkflowWatcherState,
} from '@canopy/ui-app/workflows';
import { resolveAutomationPipelineTarget } from '@canopy/desktop-shared/lib/automation-pipeline-target';
import { workflowPageIdForActivity } from './edit-target';

export interface RunFeedNames {
  readonly project: (projectId: string) => string | undefined;
  readonly worktree: (
    projectId: string,
    worktreeId: string,
  ) => string | undefined;
  readonly chat: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => string | undefined;
  readonly bot: (botId: string) => string | undefined;
  readonly pipeline?: (pipelineId: string) => string | undefined;
  readonly watcherDestination: (
    watcher: AppAdvisorWatcherSummary,
  ) => string | undefined;
}

export interface RunFeedInput {
  readonly executions: readonly ExecutionSummary[];
  readonly executionsKnown?: boolean;
  readonly runs: readonly ScheduledActivityRun[];
  readonly activities: readonly ScheduledActivity[];
  readonly watchers: readonly AppAdvisorWatcherSummary[];
  readonly activityInScope: (activity: ScheduledActivity) => boolean;
  readonly orphanRunInScope: (run: ScheduledActivityRun) => boolean;
  readonly executionInScope: (execution: ExecutionSummary) => boolean;
  readonly cloudRuns?: readonly WorkerPipelineExecutionView[];
  readonly cloudRunInScope?: (view: WorkerPipelineExecutionView) => boolean;
  readonly watcherInScope: (watcher: AppAdvisorWatcherSummary) => boolean;
  readonly executionActions: (
    execution: ExecutionSummary,
  ) => readonly WorkflowRunAction[];
  readonly automationRunResult: (
    run: ScheduledActivityRun,
    activity: ScheduledActivity | undefined,
  ) => WorkflowRunResult;
  readonly automationRunOpensChat?: (run: ScheduledActivityRun) => boolean;
  readonly names: RunFeedNames;
}

export function automationRunKey(runId: string): string {
  return `automation-run:${runId}`;
}

export function pipelineRunKey(executionId: string): string {
  return `pipeline-run:${executionId}`;
}

export function watcherRunKey(watcherId: string): string {
  return `watcher:${watcherId}`;
}

export function automationLibraryKey(activityId: string): string {
  return `automation:${activityId}`;
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function automationRunStarter(run: ScheduledActivityRun): WorkflowRunStarter {
  switch (run.trigger) {
    case 'scheduled':
      return 'schedule';
    case 'catch_up':
      return 'catch-up';
    case 'manual':
      return 'run-now';
    case undefined:
      return run.manual ? 'run-now' : 'schedule';
  }
}

function executionStarter(execution: ExecutionSummary): WorkflowRunStarter {
  return workflowRunStarterOf({
    initiator: execution.initiator,
    event: execution.event_name,
    hook: execution.trigger_source?.kind === 'hook',
  });
}

const PIPELINE_NO_PROJECT_LABEL = 'No project';
const PIPELINE_DESTINATION_UNAVAILABLE_LABEL = 'Unavailable destination';

function joinWhere(
  project: string | undefined,
  place: string | undefined,
): string | undefined {
  if (project && place) return `${project} · ${place}`;
  return project ?? place;
}

function pipelineAutomationWhere(
  action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
  names: RunFeedNames,
): string | undefined {
  const destination = resolveAutomationPipelineTarget(action);
  if (!destination) return PIPELINE_DESTINATION_UNAVAILABLE_LABEL;
  switch (destination.kind) {
    case 'global':
      return PIPELINE_NO_PROJECT_LABEL;
    case 'project':
      return names.project(destination.workspaceId);
    case 'task':
      return joinWhere(
        names.project(destination.workspaceId),
        names.worktree(destination.workspaceId, destination.taskId) ??
          'existing task',
      );
    case 'new_worktree':
      return joinWhere(names.project(destination.workspaceId), 'new worktree');
  }
}

function automationRunWhere(
  action: AutomationAction | undefined,
  run: ScheduledActivityRun,
  names: RunFeedNames,
): string | undefined {
  if (action === undefined) {
    const projectId = run.target?.workspaceId ?? run.result?.projectId;
    return projectId ? names.project(projectId) : undefined;
  }
  switch (action.type) {
    case 'app_advisor_prompt':
      return action.botId === undefined || action.botId === APP_ADVISOR_BOT_ID
        ? botTargetName(APP_ADVISOR_BOT_ID, names.bot)
        : names.bot(action.botId);
    case 'standalone_prompt':
      return joinWhere(names.project(action.chatProjectId), 'new chat');
    case 'worktree_prompt':
      return joinWhere(
        names.project(action.workspaceId),
        action.existingWorktreeId
          ? (names.worktree(action.workspaceId, action.existingWorktreeId) ??
              'new chat')
          : 'new worktree',
      );
    case 'worktree_session_prompt':
      return joinWhere(
        names.project(action.workspaceId),
        names.chat(action.workspaceId, action.worktreeId, action.chatId) ??
          action.chatTitle,
      );
    case 'worktree_pipeline':
      return pipelineAutomationWhere(action, names);
    case 'pipeline_execution_resume':
      return action.projectId ? names.project(action.projectId) : undefined;
  }
}

interface ActionPhrases {
  readonly running: string;
  readonly done: string;
  readonly failed: string;
}

function askPhrases(target: string): ActionPhrases {
  return {
    running: `Asking ${target}`,
    done: `Asked ${target}`,
    failed: `Could not ask ${target}`,
  };
}

function deletedAutomationPhrases(
  run: ScheduledActivityRun,
  names: RunFeedNames,
): ActionPhrases {
  if (run.result?.pipelineExecutionId) {
    return {
      running: 'Running a workflow',
      done: 'Ran a workflow',
      failed: 'The workflow failed',
    };
  }
  if (run.result?.appAdvisorChatId) {
    const { projectId } = run.result;
    const botId = projectId === undefined ? null : botIdForProjectId(projectId);
    return askPhrases(botTargetName(botId ?? APP_ADVISOR_BOT_ID, names.bot));
  }
  return {
    running: 'Running',
    done: 'Ran a workflow that was deleted',
    failed: 'The run failed',
  };
}

function automationActionPhrases(
  action: AutomationAction,
  names: RunFeedNames,
): ActionPhrases {
  switch (action.type) {
    case 'app_advisor_prompt':
      return askPhrases(
        botTargetName(action.botId ?? APP_ADVISOR_BOT_ID, names.bot),
      );
    case 'standalone_prompt':
    case 'worktree_prompt': {
      const project = names.project(
        action.type === 'standalone_prompt'
          ? action.chatProjectId
          : action.workspaceId,
      );
      const target = project ? ` in ${project}` : '';
      return {
        running: `Starting a chat${target}`,
        done: `Started a chat${target}`,
        failed: `Could not start a chat${target}`,
      };
    }
    case 'worktree_session_prompt': {
      const chat =
        names.chat(action.workspaceId, action.worktreeId, action.chatId) ??
        action.chatTitle;
      const target = chat ? ` to ${chat}` : ' to a chat';
      return {
        running: `Sending a message${target}`,
        done: `Sent a message${target}`,
        failed: `Could not send a message${target}`,
      };
    }
    case 'worktree_pipeline': {
      const name = action.pipelineName ?? names.pipeline?.(action.pipelineId);
      if (name === undefined) {
        return {
          running: 'Running a workflow',
          done: 'Ran a workflow',
          failed: 'The workflow failed',
        };
      }
      return {
        running: `Running workflow ${name}`,
        done: `Workflow ${name} finished`,
        failed: `Workflow ${name} failed`,
      };
    }
    case 'pipeline_execution_resume':
      return {
        running: `Resuming workflow ${action.pipelineName}`,
        done: `Resumed workflow ${action.pipelineName}`,
        failed: `Could not resume workflow ${action.pipelineName}`,
      };
  }
}

function describeAutomationAction(
  action: AutomationAction | undefined,
  run: ScheduledActivityRun,
  status: WorkflowRunStatus,
  names: RunFeedNames,
): string {
  const phrases = action
    ? automationActionPhrases(action, names)
    : deletedAutomationPhrases(run, names);
  if (status === 'running' || status === 'queued' || status === 'waiting')
    return phrases.running;
  return status === 'failure' ? phrases.failed : phrases.done;
}

function describeSkip(run: ScheduledActivityRun): string {
  switch (run.skipReason) {
    case 'if_command_exit':
      return 'If command did not pass, so nothing ran';
    case 'idempotency':
      return 'If command reported a result already handled, so nothing ran';
    case 'already_running':
      return 'The previous run was still going, so this one was skipped';
    case 'host_unavailable':
      return AUTOMATION_HOST_UNAVAILABLE_SKIP_MESSAGE.replace(/\.$/u, '');
    case undefined:
      return run.error ?? 'Skipped, so nothing ran';
  }
}

const FAILURE_REASON_DETAIL: Readonly<
  Partial<Record<AutomationFailureReason, string>>
> = {
  workflow_limit: "Couldn't start: too many workflows were running at once",
  memory_pressure: "Couldn't start: memory was low",
  service_unavailable:
    "Couldn't start: the app's background service wasn't running",
  no_credits: "Couldn't finish: out of credits",
};

function describeMissed(run: ScheduledActivityRun): string {
  const omitted = run.omittedCount ?? 0;
  if (omitted <= 0) return 'The app was not running';
  const more = run.missedOccurrencesTruncated === true ? ' or more' : '';
  return `The app was not running. ${String(omitted)}${more} more missed`;
}

function automationRunDetail(
  run: ScheduledActivityRun,
  activity: ScheduledActivity | undefined,
  status: WorkflowRunStatus,
  names: RunFeedNames,
  outputGone: boolean,
): string {
  if (status === 'skipped') return describeSkip(run);
  if (status === 'missed') return describeMissed(run);
  if (run.ifCommandError) {
    return `If command could not run: ${run.ifCommandError}`;
  }
  const parts: string[] = [];
  const gated =
    activity?.ifCommand !== undefined || run.ifCommandOutput !== undefined;
  if (gated) parts.push('If command passed');
  if (status === 'canceled') {
    parts.push('Canceled');
  } else {
    const action = describeAutomationAction(
      activity?.action,
      run,
      status,
      names,
    );
    const reasonDetail =
      status === 'failure' && run.failureReason
        ? FAILURE_REASON_DETAIL[run.failureReason]
        : undefined;
    if (reasonDetail) parts.push(action, reasonDetail);
    else
      parts.push(
        status === 'failure' && run.error ? `${action}: ${run.error}` : action,
      );
  }
  if (outputGone) parts.push('The run output is no longer kept');
  return parts.join(' · ');
}

function botModeAttention(
  execution: ExecutionSummary | undefined,
): WorkflowRunRow['attention'] | undefined {
  const block = parseBotModeStepBlock(execution?.bot_mode_block);
  return block === undefined
    ? undefined
    : {
        kind: 'bot-mode',
        botId: block.botId,
        needsApproval: block.reason === 'needs_approval',
      };
}

function botModeDetail(
  execution: ExecutionSummary,
  names: RunFeedNames,
): string | undefined {
  const block = parseBotModeStepBlock(execution.bot_mode_block);
  if (block === undefined) return undefined;
  const bot =
    block.botId === null
      ? null
      : block.botId === APP_ADVISOR_BOT_ID
        ? botTargetName(block.botId, names.bot)
        : (names.bot(block.botId) ?? null);
  if (block.reason === 'mode_unavailable')
    return 'Stopped: a Bot’s mode couldn’t be read';
  const mode = block.mode === null ? null : botModeLabel(block.mode);
  return block.reason === 'needs_approval'
    ? `Needs your approval: ${bot ?? 'its Bot'} is on ${mode ?? 'a mode'} that asks first, and this run couldn’t ask`
    : `Stopped: ${bot ?? 'its Bot'}’s mode doesn’t allow one of its steps`;
}

function botModeActions(
  execution: ExecutionSummary | undefined,
): readonly WorkflowRunAction[] {
  const block = parseBotModeStepBlock(execution?.bot_mode_block);
  return block !== undefined && botModeBlockCanReview(block)
    ? ['review-bot-mode']
    : [];
}

function executionDetail(
  execution: ExecutionSummary,
  names: RunFeedNames,
): string | undefined {
  const blocked = botModeDetail(execution, names);
  if (blocked !== undefined) return blocked;
  if (execution.status === 'paused') {
    const label = compactPipelineStatusReasonLabel(execution.status_reasons);
    return label === 'Paused' ? 'Waiting for you' : label;
  }
  return undefined;
}

function mergeActions(
  ...groups: readonly (readonly WorkflowRunAction[])[]
): readonly WorkflowRunAction[] {
  return Array.from(new Set(groups.flat()));
}

function automationRunEndedAt(run: ScheduledActivityRun): number | undefined {
  const completed = parseTime(run.completedAt);
  if (completed !== undefined) return completed;
  const started = parseTime(run.startedAt);
  return started !== undefined && run.durationMs !== undefined
    ? started + run.durationMs
    : undefined;
}

function automationRowResult(
  run: ScheduledActivityRun,
  activity: ScheduledActivity | undefined,
  status: WorkflowRunStatus,
  outputGone: boolean,
  hasLiveExecution: boolean,
  input: RunFeedInput,
): WorkflowRunResult {
  if (status === 'skipped' || status === 'missed') return { available: false };
  if (outputGone) {
    return { available: false, reason: 'The run output is no longer kept.' };
  }
  if (hasLiveExecution) return { available: true };
  return input.automationRunResult(run, activity);
}

function buildAutomationRow(
  run: ScheduledActivityRun,
  activity: ScheduledActivity | undefined,
  executionsById: ReadonlyMap<string, ExecutionSummary>,
  input: RunFeedInput,
): { row: WorkflowAutomationRunRow; ownedExecutionId: string | undefined } {
  const recorded = normalizeAutomationRunStatus(run.status);
  const executionId = run.result?.pipelineExecutionId;
  const linked =
    executionId !== undefined ? executionsById.get(executionId) : undefined;
  const owns =
    executionId !== undefined &&
    (activity?.action.type === 'worktree_pipeline' ||
      (activity?.action.type !== 'pipeline_execution_resume' &&
        linked !== undefined &&
        (parseTime(linked.started_at) ?? 0) >=
          (parseTime(run.startedAt) ?? Number.POSITIVE_INFINITY)));
  const execution = owns ? linked : undefined;
  const outputGone =
    owns &&
    execution === undefined &&
    recorded !== 'running' &&
    input.executionsKnown !== false;
  const status: WorkflowRunStatus =
    execution && run.failureReason !== 'artifact_not_published'
      ? workflowRunStatusFromPipeline(execution.status)
      : recorded;
  const result = automationRowResult(
    run,
    activity,
    status,
    outputGone,
    execution !== undefined,
    input,
  );
  const row: WorkflowAutomationRunRow = {
    kind: 'automation',
    key: automationRunKey(run.id),
    runId: run.id,
    activityId: run.activityId,
    name: run.activityName || activity?.name || 'Workflow',
    status,
    starter: automationRunStarter(run),
    where: automationRunWhere(activity?.action, run, input.names),
    startedAt: parseTime(run.startedAt),
    endedAt: execution
      ? parseTime(execution.completed_at)
      : automationRunEndedAt(run),
    detail:
      (execution === undefined
        ? undefined
        : botModeDetail(execution, input.names)) ??
      automationRunDetail(run, activity, status, input.names, outputGone),
    ...(botModeAttention(execution) === undefined
      ? {}
      : { attention: botModeAttention(execution) }),
    ...(status === 'skipped' && run.ifCommandOutput
      ? { output: run.ifCommandOutput }
      : {}),
    actions: mergeActions(
      botModeActions(execution),
      execution
        ? input
            .executionActions(execution)
            .filter((action) => action !== 'hide')
        : [],
      run.cancellable === true && run.status === 'running' ? ['cancel'] : [],
      status === 'failure' && run.failureReason === 'workflow_limit'
        ? ['edit-limit']
        : [],
      execution && input.automationRunOpensChat?.(run) === true
        ? ['go-to-chat']
        : [],
      activity && workflowPageIdForActivity(activity) !== undefined
        ? ['open-workflow']
        : [],
      activity ? ['open-library'] : [],
    ),
    ...(activity ? { libraryRowKey: automationLibraryKey(activity.id) } : {}),
    ...(executionId !== undefined && owns
      ? { linkedExecutionId: executionId }
      : {}),
    cancellable: run.cancellable === true && run.status === 'running',
    result,
  };
  return { row, ownedExecutionId: execution ? executionId : undefined };
}

function buildPipelineRow(
  execution: ExecutionSummary,
  input: RunFeedInput,
): WorkflowPipelineRunRow {
  const project =
    execution.project_id === undefined
      ? NO_PROJECT_LABEL
      : input.names.project(execution.project_id);
  const worktree =
    execution.project_id && execution.worktree_id
      ? input.names.worktree(execution.project_id, execution.worktree_id)
      : undefined;
  return {
    kind: 'pipeline',
    key: pipelineRunKey(execution.id),
    name: execution.pipeline_name,
    status: workflowRunStatusFromPipeline(execution.status),
    starter: executionStarter(execution),
    ...(input.cloudRuns === undefined ? {} : { location: 'local' }),
    where: joinWhere(project, worktree),
    startedAt: parseTime(execution.started_at),
    endedAt: parseTime(execution.completed_at),
    detail: executionDetail(execution, input.names),
    actions: mergeActions(
      botModeActions(execution),
      input.executionActions(execution),
    ),
    ...(botModeAttention(execution) === undefined
      ? {}
      : { attention: botModeAttention(execution) }),
    result: { available: true },
    summary: execution,
  };
}

function watcherState(watcher: AppAdvisorWatcherSummary): WorkflowWatcherState {
  switch (watcher.status) {
    case 'active':
      return 'watching';
    case 'firing':
      return 'firing';
    case 'fired':
      return 'fired';
    case 'delivery_failed':
      return 'delivery-failed';
  }
}

function buildWatcherRow(
  watcher: AppAdvisorWatcherSummary,
  input: RunFeedInput,
): WorkflowWatcherRunRow {
  const state = watcherState(watcher);
  const subscriberLabel = input.names.watcherDestination(watcher);
  return {
    kind: 'watcher',
    key: watcherRunKey(watcher.id),
    watcherId: watcher.id,
    state,
    name: watcher.label,
    status: workflowRunStatusFromWatcher(state),
    starter: 'chat',
    where: subscriberLabel,
    ...(subscriberLabel ? { subscriberLabel } : {}),
    startedAt: parseTime(watcher.createdAt),
    endedAt: parseTime(watcher.completedAt ?? watcher.firedAt),
    detail:
      state === 'delivery-failed'
        ? (watcher.deliveryError ?? 'The result could not be delivered')
        : undefined,
    actions:
      state === 'watching'
        ? ['cancel', 'inspect', 'go-to-chat']
        : ['inspect', 'go-to-chat'],
    result: { available: true },
  };
}

export function mergeAutomationRuns(
  ...pages: readonly (readonly ScheduledActivityRun[])[]
): ScheduledActivityRun[] {
  const seen = new Set<string>();
  const merged: ScheduledActivityRun[] = [];
  for (const page of pages) {
    for (const run of page) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      merged.push(run);
    }
  }
  return merged;
}

export function buildWorkflowRunRows(
  input: RunFeedInput,
): readonly WorkflowRunRow[] {
  const activitiesById = new Map(
    input.activities.map((activity) => [activity.id, activity]),
  );
  const executionsById = new Map(
    input.executions.map((execution) => [execution.id, execution]),
  );
  const rows: WorkflowRunRow[] = [];
  const ownedExecutionIds = new Set<string>();

  for (const run of mergeAutomationRuns(input.runs)) {
    const activity = activitiesById.get(run.activityId);
    const inScope = activity
      ? input.activityInScope(activity)
      : input.orphanRunInScope(run);
    if (!inScope) continue;
    const { row, ownedExecutionId } = buildAutomationRow(
      run,
      activity,
      executionsById,
      input,
    );
    rows.push(row);
    if (ownedExecutionId !== undefined) ownedExecutionIds.add(ownedExecutionId);
  }

  for (const execution of input.executions) {
    if (execution.parent_execution_id !== undefined) continue;
    if (execution.hidden === true) continue;
    if (ownedExecutionIds.has(execution.id)) continue;
    if (!input.executionInScope(execution)) continue;
    rows.push(buildPipelineRow(execution, input));
  }

  for (const view of input.cloudRuns ?? []) {
    if (!isListedCloudRun(view)) continue;
    if (input.cloudRunInScope && !input.cloudRunInScope(view)) continue;
    rows.push(cloudWorkflowRunRow(view));
  }

  for (const watcher of input.watchers) {
    if (!input.watcherInScope(watcher)) continue;
    rows.push(buildWatcherRow(watcher, input));
  }

  return sortWorkflowRunRows(rows);
}

export function runsForAutomation(
  rows: readonly WorkflowRunRow[],
  activityId: string,
): readonly WorkflowRunRow[] {
  return rows.filter(
    (row) => row.kind === 'automation' && row.activityId === activityId,
  );
}

export function activitiesWithRunHistory(
  runs: readonly ScheduledActivityRun[],
  activities: readonly ScheduledActivity[],
  activityInScope: (activity: ScheduledActivity) => boolean,
): readonly ScheduledActivity[] {
  const withRuns = new Set(runs.map((run) => run.activityId));
  return activities.filter(
    (activity) =>
      (withRuns.has(activity.id) || activity.lastResult !== undefined) &&
      activityInScope(activity),
  );
}

const LOAD_MORE_CONCURRENCY = 3;
const LOAD_MORE_PAGE_SIZE = 50;
const LOAD_MORE_MAX_ROUNDS = 5;

export interface OlderAutomationRunsRequest {
  readonly activities: readonly ScheduledActivity[];
  readonly cursors: Map<string, string | null>;
  readonly listedRunIds: ReadonlySet<string>;
  readonly listRuns: (request: {
    activityId: string;
    limit: number;
    cursor?: string;
  }) => Promise<{
    readonly runs: readonly ScheduledActivityRun[];
    readonly nextCursor: string | null;
  }>;
}

export async function loadOlderAutomationRuns({
  activities,
  cursors,
  listedRunIds,
  listRuns,
}: OlderAutomationRunsRequest): Promise<{
  readonly loaded: readonly ScheduledActivityRun[];
  readonly failed: boolean;
}> {
  const loaded: ScheduledActivityRun[] = [];
  let failed = false;
  for (
    let round = 0, added = false;
    round < LOAD_MORE_MAX_ROUNDS && !added && !failed;
    round += 1
  ) {
    const queue = activities.filter(
      (activity) => cursors.get(activity.id) !== null,
    );
    if (queue.length === 0) break;
    const worker = async (): Promise<void> => {
      for (
        let activity = queue.shift();
        activity !== undefined;
        activity = queue.shift()
      ) {
        const cursor = cursors.get(activity.id);
        try {
          const response = await listRuns({
            activityId: activity.id,
            limit: LOAD_MORE_PAGE_SIZE,
            ...(cursor ? { cursor } : {}),
          });
          loaded.push(...response.runs);
          cursors.set(activity.id, response.nextCursor);
        } catch {
          failed = true;
        }
      }
    };
    await Promise.all(
      Array.from({ length: LOAD_MORE_CONCURRENCY }, () => worker()),
    );
    added = loaded.some((run) => !listedRunIds.has(run.id));
  }
  return { loaded, failed };
}
