import { automationIdsShownRunning } from '@canopy/desktop-shared/lib/automation-run-phase';
import type {
  AutomationAction,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import type {
  ExecutionSummary,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import type { WorkflowTarget } from '@canopy/pipeline-interop/workflow-target';
import { scheduleWaitLabel } from '@canopy/desktop-shared/lib/automation-memory-hold';
import { creditsHoldLabel } from '@canopy/desktop-shared/lib/automation-credits-hold';
import { botTargetName } from '@canopy/protocol/ui-labels';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { WorkflowChangedByRow } from '@canopy/protocol/pipelines';
import { authorShareRemoteIds } from '@canopy/protocol/sharing';
import {
  describeFiveFieldCron,
  type WorkflowLastRunState,
} from '@canopy/ui-shared/lib';
import { ownShareAudienceText } from '@canopy/ui-shared/components';
import {
  describePipelineTriggers,
  describeRunUnavailable,
  describeStepCount,
  formatClockTime,
  formatOneTimeTrigger,
  isScheduleFailing,
  pipelineTriggerKinds,
  type WorkflowLibraryAction,
  type WorkflowLibraryChanger,
  type WorkflowLibraryMaker,
  type WorkflowLibraryRow,
  type WorkflowLibraryRunsIn,
  type WorkflowLibrarySource,
  type WorkflowStepGlyph,
  type WorkflowTriggerKind,
  WORKFLOW_NO_PROJECT,
  withoutAutomationOwnedPipelines,
} from '@canopy/ui-app/workflows';
import {
  WORKFLOW_SCHEDULE_STOP_TEXT,
  workflowScheduleStop,
} from '@canopy/desktop-shared/lib/workflow-schedule-destination';
import { canDuplicateAutomation } from './automation-duplicate';
import { automationLibraryKey } from './run-feed';
import { activityProjectId } from './schedule-filter';

export interface LibrarySharer {
  readonly name: string;
  readonly isPerson: boolean;
}

export interface LibrarySharedAutomation {
  readonly remoteId: string;
  readonly name: string;
  readonly triggerKind: 'cron' | 'one_time';
  readonly actionType: AutomationAction['type'];
  readonly sharer?: LibrarySharer;
  readonly createdById?: string;
  readonly updatedAt?: string;
}

export interface LibraryProjectionInput {
  readonly activities: readonly ScheduledActivity[];
  readonly recentRuns: readonly ScheduledActivityRun[];
  readonly pipelines: readonly PipelineInfo[];
  readonly ownedPipelineIds?: ReadonlySet<string>;
  readonly disabledPipelineIds: ReadonlySet<string>;
  readonly executions: readonly ExecutionSummary[];
  readonly sharedAutomations: readonly LibrarySharedAutomation[];
  readonly installedRemoteIds?: ReadonlySet<string>;
  readonly installingRemoteIds?: ReadonlySet<string>;
  readonly viewerId?: string | null;
  readonly now: number;
  readonly locale?: string;
  readonly currentProjectId?: string;
  readonly currentWorktree?: { readonly name: string; readonly cwd: string };
  readonly nextRun: (activity: ScheduledActivity, now: Date) => Date | null;
  readonly projectName: (projectId: string) => string | undefined;
  readonly botName: (botId: string) => string | undefined;
  readonly lastOpenedAt?: (pipelineId: string) => number | undefined;
  readonly chatTitle: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => string | undefined;
  readonly pipelineSteps?: (
    pipeline: PipelineInfo,
  ) => readonly WorkflowStepGlyph[] | undefined;
  readonly sharerForInstalled?: (
    activity: ScheduledActivity,
  ) => LibrarySharer | undefined;
  readonly targetUnavailable?: (
    activity: ScheduledActivity,
  ) => string | undefined;
  readonly workflowTarget?: (
    activity: ScheduledActivity,
  ) => WorkflowTarget | undefined;
}

export function workflowTargetRunsIn(
  target: WorkflowTarget | undefined,
  projectName: (projectId: string) => string | undefined,
): WorkflowLibraryRunsIn | undefined {
  if (target === undefined) return undefined;
  if (target.kind === 'project') {
    const name = projectName(target.projectId);
    return {
      kind: 'project',
      projectId: target.projectId,
      ...(name === undefined ? {} : { name }),
    };
  }
  if (target.kind === 'bot') return { kind: 'bot', botId: target.botId };
  return { kind: target.kind };
}

function automationRunsIn(
  activity: ScheduledActivity,
  input: LibraryProjectionInput,
): WorkflowLibraryRunsIn | undefined {
  return workflowTargetRunsIn(
    input.workflowTarget?.(activity),
    input.projectName,
  );
}

function sharedRunsIn(
  cells: readonly (WorkflowLibraryRunsIn | undefined)[],
): WorkflowLibraryRunsIn | undefined {
  const [first, ...rest] = cells;
  if (first === undefined) return undefined;
  const sameAs = (cell: WorkflowLibraryRunsIn | undefined): boolean =>
    cell !== undefined &&
    cell.kind === first.kind &&
    (cell.kind !== 'bot' ||
      first.kind !== 'bot' ||
      cell.botId === first.botId) &&
    (cell.kind !== 'project' ||
      first.kind !== 'project' ||
      cell.projectId === first.projectId);
  if (rest.some((cell) => cell === undefined)) return undefined;
  return rest.every(sameAs) ? first : { kind: 'several' };
}

function pipelineMaker(
  pipeline: PipelineInfo,
  input: LibraryProjectionInput,
): WorkflowLibraryMaker | undefined {
  const maker = pipeline.madeBy;
  if (maker === undefined || maker.kind === 'system') return undefined;
  if (maker.kind === 'person') return { kind: 'you' };
  return libraryAgent(maker, input);
}

function libraryAgent(
  actor: WorkflowChangedByRow['by'],
  input: LibraryProjectionInput,
): WorkflowLibraryChanger {
  if (actor.kind === 'bot') return { kind: 'bot', botId: actor.botId };
  if (actor.kind === 'web_mcp') return { kind: 'agent' };
  const projectId = actor.chat?.projectId;
  if (projectId === undefined) return { kind: 'agent' };
  const projectName = input.projectName(projectId);
  return {
    kind: 'agent',
    projectId,
    ...(projectName === undefined ? {} : { projectName }),
  };
}

function pipelineChanger(
  pipeline: PipelineInfo,
  input: LibraryProjectionInput,
): WorkflowLibraryChanger | undefined {
  const change = pipeline.changedBy;
  if (change === undefined || pipeline.source !== 'user') return undefined;
  const opened = input.lastOpenedAt?.(pipeline.id);
  if (opened === undefined) return undefined;
  const changedAt = Date.parse(change.at);
  if (!Number.isFinite(changedAt) || changedAt <= opened) return undefined;
  return libraryAgent(change.by, input);
}

export function pipelineLibraryKey(pipeline: PipelineInfo): string {
  if (pipeline.source === 'shared') {
    return `pipeline:shared:${pipeline.remoteId ?? pipeline.id}`;
  }
  if (pipeline.source === 'project') {
    return `pipeline:project:${pipeline.filePath ?? pipeline.id}`;
  }
  return `pipeline:${pipeline.source}:${pipeline.id}`;
}

export function sharedAutomationLibraryKey(remoteId: string): string {
  return `shared-automation:${remoteId}`;
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function sharedByLabel(sharer: LibrarySharer | undefined): string {
  return sharer ? `Shared by ${sharer.name}` : 'Shared';
}

function pipelineSource(pipeline: PipelineInfo): WorkflowLibrarySource {
  switch (pipeline.source) {
    case 'user':
      return 'mine';
    case 'project':
      return 'project';
    case 'shared':
      return 'shared';
    case 'bundled':
    case 'curated':
      return 'built-in';
  }
}

function pipelineSharer(pipeline: PipelineInfo): LibrarySharer | undefined {
  const owner = pipeline.owner;
  if (!owner || !owner.name) return undefined;
  return { name: owner.name, isPerson: owner.type === 'user' };
}

export function executionLastRunState(
  status: ExecutionSummary['status'],
): WorkflowLastRunState {
  switch (status) {
    case 'success':
      return 'success';
    case 'failure':
      return 'failure';
    case 'cancelled':
      return 'canceled';
    default:
      return 'running';
  }
}

export function latestExecutions(
  executions: readonly ExecutionSummary[],
): ReadonlyMap<string, ExecutionSummary> {
  const latest = new Map<string, ExecutionSummary>();
  for (const execution of executions) {
    if (execution.parent_execution_id !== undefined) continue;
    const current = latest.get(execution.pipeline_id);
    if (
      current === undefined ||
      (parseTime(execution.started_at) ?? 0) >
        (parseTime(current.started_at) ?? 0)
    ) {
      latest.set(execution.pipeline_id, execution);
    }
  }
  return latest;
}

export function pipelineShareLinkItemId(
  pipeline: PipelineInfo,
): string | undefined {
  if (pipeline.source !== 'shared' || !pipeline.remoteId) return undefined;
  return pipeline.publicShare ||
    pipeline.shareScope === 'team' ||
    pipeline.shareScope === 'organization'
    ? pipeline.remoteId
    : undefined;
}

function pipelineActions(
  pipeline: PipelineInfo,
  manual: boolean,
): readonly WorkflowLibraryAction[] {
  const actions: WorkflowLibraryAction[] = ['toggle'];
  if (manual) actions.push('run');
  actions.push('edit', 'view-runs', 'duplicate');
  if (pipelineShareLinkItemId(pipeline) !== undefined)
    actions.push('copy-link');
  if (pipeline.source === 'shared') {
    if (pipeline.canDelete === true) actions.push('delete');
    return actions;
  }
  actions.push('share');
  if (!pipeline.readonly) actions.push('delete');
  return actions;
}

function isInsideCheckout(cwd: string, filePath: string | undefined): boolean {
  if (!filePath) return false;
  const root = cwd.replace(/[\\/]+$/, '');
  return filePath.startsWith(`${root}/`) || filePath.startsWith(`${root}\\`);
}

function projectPipelineRow(
  pipeline: PipelineInfo,
  input: LibraryProjectionInput,
  latest: ReadonlyMap<string, ExecutionSummary>,
): WorkflowLibraryRow {
  const triggers = pipelineTriggerKinds(pipeline.triggerTypes ?? []);
  const manual = triggers.includes('manual');
  const source = pipelineSource(pipeline);
  const steps = input.pipelineSteps?.(pipeline);
  const sharer = source === 'shared' ? pipelineSharer(pipeline) : undefined;
  const execution = latest.get(pipeline.id);
  const lastRunState = execution
    ? executionLastRunState(execution.status)
    : undefined;
  const projectId =
    pipeline.source === 'project' ? input.currentProjectId : undefined;
  return {
    key: pipelineLibraryKey(pipeline),
    kind: 'pipeline',
    name: pipeline.name,
    triggers,
    triggerText: describePipelineTriggers(triggers),
    steps: steps ?? [],
    summary: steps ? describeStepCount(steps.length) : '',
    ...(pipeline.description ? { description: pipeline.description } : {}),
    source,
    ...(source === 'mine'
      ? pipeline.remote
        ? { sourceLabel: ownShareAudienceText(pipeline.remote.shareScope) }
        : {}
      : {
          sourceLabel:
            source === 'shared'
              ? sharedByLabel(sharer)
              : source === 'project'
                ? 'From project'
                : 'Built-in',
        }),
    ...(sharer?.isPerson ? { sourceIsPerson: true } : {}),
    ...(execution && lastRunState
      ? {
          lastRun: {
            state: lastRunState,
            ...(lastRunState === 'running'
              ? {}
              : {
                  at: parseTime(execution.completed_at ?? execution.started_at),
                }),
          },
        }
      : {}),
    changedAt: parseTime(pipeline.updatedAt),
    enabled: !input.disabledPipelineIds.has(pipeline.id),
    ...(projectId
      ? { projectId, projectName: input.projectName(projectId) }
      : {}),
    ...(pipeline.source === 'project' &&
    input.currentWorktree &&
    isInsideCheckout(input.currentWorktree.cwd, pipeline.filePath)
      ? { sourceDetail: input.currentWorktree.name }
      : {}),
    actions: pipelineActions(pipeline, manual),
    ...(manual
      ? {}
      : { runUnavailableLabel: describeRunUnavailable(triggers) }),
    ...madeByField(pipelineMaker(pipeline, input)),
    ...changedByField(pipelineChanger(pipeline, input)),
  };
}

function madeByField(madeBy: WorkflowLibraryMaker | undefined): {
  readonly madeBy?: WorkflowLibraryMaker;
} {
  return madeBy === undefined ? {} : { madeBy };
}

function changedByField(changedBy: WorkflowLibraryChanger | undefined): {
  readonly changedBy?: WorkflowLibraryChanger;
} {
  return changedBy === undefined ? {} : { changedBy };
}

interface AutomationChain {
  readonly steps: readonly WorkflowStepGlyph[];
  readonly summary: string;
  readonly missingPipeline: boolean;
  readonly askBotId?: string;
  readonly runsWorkflow?: string;
}

export function findTargetPipeline(
  action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
  pipelines: readonly PipelineInfo[],
): PipelineInfo | undefined {
  const sameId = pipelines.filter(
    (pipeline) => pipeline.id === action.pipelineId,
  );
  if (action.pipelineSource === undefined) return sameId[0];
  return (
    sameId.find((pipeline) => pipeline.source === action.pipelineSource) ??
    undefined
  );
}

function askBotSummary(botId: string, input: LibraryProjectionInput): string {
  return `Ask ${botTargetName(botId, input.botName)}`;
}

function automationChain(
  action: AutomationAction,
  input: LibraryProjectionInput,
): AutomationChain {
  switch (action.type) {
    case 'app_advisor_prompt':
      return {
        steps: ['advisor'],
        summary: askBotSummary(action.botId ?? APP_ADVISOR_BOT_ID, input),
        missingPipeline: false,
        ...(action.botId !== undefined && action.botId !== APP_ADVISOR_BOT_ID
          ? { askBotId: action.botId }
          : {}),
      };
    case 'standalone_prompt':
    case 'worktree_prompt': {
      const project = input.projectName(
        action.type === 'standalone_prompt'
          ? action.chatProjectId
          : action.workspaceId,
      );
      return {
        steps: ['chat'],
        summary: project ? `Start chat in ${project}` : 'Start chat',
        missingPipeline: false,
      };
    }
    case 'worktree_session_prompt': {
      const chat =
        input.chatTitle(action.workspaceId, action.worktreeId, action.chatId) ??
        action.chatTitle;
      return {
        steps: ['message'],
        summary: chat ? `Send message to ${chat}` : 'Send message',
        missingPipeline: false,
      };
    }
    case 'worktree_pipeline': {
      const target = findTargetPipeline(action, input.pipelines);
      const known = target?.name ?? action.pipelineName;
      const name = known ?? action.pipelineId;
      const runsWorkflow = known === undefined ? {} : { runsWorkflow: known };
      if (!target) {
        return {
          steps: ['pipeline'],
          summary: name,
          missingPipeline: true,
          ...runsWorkflow,
        };
      }
      const steps = input.pipelineSteps?.(target);
      return steps
        ? {
            steps,
            summary: describeStepCount(steps.length),
            missingPipeline: false,
          }
        : {
            steps: ['pipeline'],
            summary: name,
            missingPipeline: false,
            ...runsWorkflow,
          };
    }
    case 'pipeline_execution_resume':
      return {
        steps: ['pipeline'],
        summary: `Resume ${action.pipelineName}`,
        missingPipeline: false,
      };
  }
}

function automationAttention(
  activity: ScheduledActivity,
  chain: AutomationChain,
  input: LibraryProjectionInput,
): string | undefined {
  if (activity.sharedPipelineReview) {
    return 'Review needed: the shared workflow changed';
  }
  if (chain.missingPipeline) return 'The workflow it runs is missing';
  const stop = workflowScheduleStop(activity);
  if (stop !== undefined) return WORKFLOW_SCHEDULE_STOP_TEXT[stop].attention;
  const unavailable = input.targetUnavailable?.(activity);
  if (unavailable) return unavailable;
  if (activity.failureCount === 1) return 'The last run failed';
  if (activity.failureCount > 1) {
    return `Failed the last ${String(activity.failureCount)} runs`;
  }
  return undefined;
}

export function automationTrigger(
  activity: ScheduledActivity,
  locale: string | undefined,
  options?: { readonly localClock?: boolean },
): { readonly kind: WorkflowTriggerKind; readonly text: string } {
  if (activity.schedule.kind === 'cron') {
    return {
      kind: 'schedule',
      text:
        describeFiveFieldCron(
          activity.schedule.expression,
          options?.localClock === true
            ? {
                formatTime: (hour, minute) =>
                  formatClockTime(hour, minute, locale),
              }
            : undefined,
        ) ?? activity.schedule.expression,
    };
  }
  const runAt = parseTime(activity.schedule.runAt);
  return {
    kind: 'once',
    text:
      runAt === undefined
        ? activity.schedule.runAt
        : formatOneTimeTrigger(runAt, locale),
  };
}

export function compactAutomationTrigger(
  trigger: ReturnType<typeof automationTrigger>,
): string {
  if (trigger.kind === 'once') {
    return `Once · ${trigger.text.replace(' at ', ', ')}`;
  }
  const weekday = /^Every weekday at (.+)$/.exec(trigger.text);
  if (weekday?.[1]) return `Weekdays · ${weekday[1]}`;
  const daily = /^Every day at (.+)$/.exec(trigger.text);
  if (daily?.[1]) return `Daily · ${daily[1]}`;
  const weekly = /^Every ([A-Z][a-z]+) at (.+)$/.exec(trigger.text);
  if (weekly?.[1] && weekly[2]) {
    return `Weekly · ${weekly[1].slice(0, 3)} ${weekly[2]}`;
  }
  return trigger.text;
}

function automationActions(
  activity: ScheduledActivity,
  opensWorkflow: boolean,
): readonly WorkflowLibraryAction[] {
  const actions: WorkflowLibraryAction[] = ['toggle', 'run', 'edit'];
  if (opensWorkflow) actions.push('open-workflow');
  actions.push('view-runs');
  if (canDuplicateAutomation(activity)) actions.push('duplicate');
  if (activity.action.type !== 'pipeline_execution_resume') {
    actions.push('share');
  }
  actions.push('delete');
  return actions;
}

function projectAutomationRow(
  activity: ScheduledActivity,
  runningActivityIds: ReadonlySet<string>,
  input: LibraryProjectionInput,
): WorkflowLibraryRow {
  const trigger = automationTrigger(activity, input.locale, {
    localClock: true,
  });
  const runs = scheduledUserPipeline(activity, input.pipelines);
  const triggers = runs
    ? Array.from(
        new Set([
          trigger.kind,
          ...pipelineTriggerKinds(runs.triggerTypes ?? []),
        ]),
      )
    : [trigger.kind];
  const searchText = runs
    ? [runs.name, runs.description ?? ''].join('\n').trim()
    : '';
  const chain = automationChain(activity.action, input);
  const installed = activity.installedFrom !== undefined;
  const sharer = installed ? input.sharerForInstalled?.(activity) : undefined;
  const attention = automationAttention(activity, chain, input);
  const next = input.nextRun(activity, new Date(input.now));
  const creditsLabel = creditsHoldLabel(activity);
  const waitingLabel = creditsLabel ?? scheduleWaitLabel(activity);
  const projectId = activityProjectId(activity);
  const projectName = projectId ? input.projectName(projectId) : undefined;
  const runsIn = automationRunsIn(activity, input);
  const lastRun: WorkflowLibraryRow['lastRun'] = runningActivityIds.has(
    activity.id,
  )
    ? { state: 'running' }
    : activity.lastResult
      ? {
          state: activity.lastResult.status,
          at: parseTime(activity.lastResult.completedAt),
        }
      : undefined;
  return {
    key: automationLibraryKey(activity.id),
    kind: 'automation',
    name: activity.name,
    triggers,
    triggerText: trigger.text,
    steps: activity.ifCommand ? ['gate', ...chain.steps] : chain.steps,
    summary: chain.summary,
    ...(chain.runsWorkflow !== undefined
      ? { runsWorkflow: chain.runsWorkflow }
      : {}),
    ...(chain.askBotId !== undefined ? { askBotId: chain.askBotId } : {}),
    ...(searchText ? { searchText } : {}),
    source: installed ? 'shared' : 'mine',
    ...(installed
      ? { sourceLabel: sharedByLabel(sharer) }
      : activity.remote
        ? { sourceLabel: 'Shared by you' }
        : {}),
    ...(sharer?.isPerson ? { sourceIsPerson: true } : {}),
    ...(attention ? { attention } : {}),
    ...(isScheduleFailing(activity) ? { failing: true as const } : {}),
    ...(lastRun ? { lastRun } : {}),
    ...(next ? { nextRunAt: next.getTime() } : {}),
    ...(waitingLabel ? { waitingLabel } : {}),
    ...(creditsLabel ? { waitingTone: 'attention' as const } : {}),
    changedAt: parseTime(activity.updatedAt),
    enabled: activity.enabled,
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    ...(runsIn ? { runsIn } : {}),
    actions: automationActions(activity, runs !== undefined),
    ...addedByField(activity.addedBy, input),
  };
}

function addedByField(
  addedBy: ScheduledActivity['addedBy'],
  input: LibraryProjectionInput,
): { readonly addedBy?: WorkflowLibraryMaker } {
  if (addedBy === undefined) return {};
  if (addedBy.kind === 'person') return { addedBy: { kind: 'you' } };
  if (addedBy.kind === 'bot')
    return { addedBy: { kind: 'bot', botId: addedBy.botId } };
  const { projectId } = addedBy;
  const projectName =
    projectId === undefined ? undefined : input.projectName(projectId);
  return {
    addedBy: {
      kind: 'agent',
      ...(projectId === undefined ? {} : { projectId }),
      ...(projectName === undefined ? {} : { projectName }),
    },
  };
}

function sharedAutomationGlyph(
  actionType: AutomationAction['type'],
): WorkflowStepGlyph {
  switch (actionType) {
    case 'app_advisor_prompt':
      return 'advisor';
    case 'standalone_prompt':
    case 'worktree_prompt':
      return 'chat';
    case 'worktree_session_prompt':
      return 'message';
    case 'worktree_pipeline':
    case 'pipeline_execution_resume':
      return 'pipeline';
  }
}

const SHARED_AUTOMATION_SUMMARIES: Readonly<
  Record<Exclude<WorkflowStepGlyph, 'advisor'>, string>
> = {
  chat: 'Start chat',
  message: 'Send message',
  pipeline: 'Run a workflow',
  gate: '',
  agent: '',
  script: '',
  input: '',
  step: '',
};

function projectSharedAutomationRow(
  share: LibrarySharedAutomation,
  input: LibraryProjectionInput,
): WorkflowLibraryRow {
  const glyph = sharedAutomationGlyph(share.actionType);
  return {
    key: sharedAutomationLibraryKey(share.remoteId),
    kind: 'automation',
    name: share.name,
    triggers: [share.triggerKind === 'cron' ? 'schedule' : 'once'],
    triggerText: share.triggerKind === 'cron' ? 'On a schedule' : 'One time',
    steps: [glyph],
    summary:
      glyph === 'advisor'
        ? askBotSummary(APP_ADVISOR_BOT_ID, input)
        : SHARED_AUTOMATION_SUMMARIES[glyph],
    source: 'shared',
    sourceLabel: sharedByLabel(share.sharer),
    ...(share.sharer?.isPerson ? { sourceIsPerson: true } : {}),
    changedAt: parseTime(share.updatedAt),
    installable: true,
    ...(input.installingRemoteIds?.has(share.remoteId)
      ? { installing: true }
      : {}),
    actions: ['add'],
  };
}

export function workflowPageSchedules(
  activities: readonly ScheduledActivity[],
): ReadonlyMap<string, readonly ScheduledActivity[]> {
  const byPipeline = new Map<string, ScheduledActivity[]>();
  for (const activity of activities) {
    const pipelineId = activity.workflowSchedule?.pipelineId;
    if (pipelineId === undefined) continue;
    const list = byPipeline.get(pipelineId) ?? [];
    list.push(activity);
    byPipeline.set(pipelineId, list);
  }
  return byPipeline;
}

export function workflowPageRowActivity(
  schedules: readonly ScheduledActivity[],
): ScheduledActivity | undefined {
  return (
    schedules.find((activity) => activity.workflowSchedule?.owner === true) ??
    [...schedules].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
    )[0]
  );
}

function projectWorkflowPageRow(
  schedules: readonly ScheduledActivity[],
  rowActivity: ScheduledActivity,
  runningActivityIds: ReadonlySet<string>,
  input: LibraryProjectionInput,
): WorkflowLibraryRow {
  const row = projectAutomationRow(rowActivity, runningActivityIds, input);
  const scheduleRows = schedules.map((activity) =>
    activity === rowActivity
      ? row
      : projectAutomationRow(activity, runningActivityIds, input),
  );
  const attention =
    row.attention ??
    scheduleRows.find((entry) => entry.attention !== undefined)?.attention;
  const on = schedules.filter((activity) => activity.enabled);
  const now = new Date(input.now);
  const nextRuns = on.flatMap((activity) => {
    if (creditsHoldLabel(activity) !== undefined) return [];
    const next = input.nextRun(activity, now);
    return next ? [next.getTime()] : [];
  });
  const nextRunAt = nextRuns.length > 0 ? Math.min(...nextRuns) : undefined;
  const usageWait = schedules
    .map((activity) => scheduleWaitLabel(activity))
    .find((label) => label !== undefined);
  const creditsWait =
    nextRunAt === undefined
      ? schedules
          .map((activity) => creditsHoldLabel(activity))
          .find((label) => label !== undefined)
      : undefined;
  const waitingLabel = creditsWait ?? usageWait;
  const running = schedules.some((activity) =>
    runningActivityIds.has(activity.id),
  );
  const latest = schedules
    .flatMap((activity) =>
      activity.lastResult
        ? [
            {
              state: activity.lastResult.status,
              at: parseTime(activity.lastResult.completedAt),
            },
          ]
        : [],
    )
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];
  const runsIn = sharedRunsIn(scheduleRows.map((entry) => entry.runsIn));
  const {
    nextRunAt: _nextRunAt,
    lastRun: _lastRun,
    runsIn: _runsIn,
    waitingLabel: _waitingLabel,
    waitingTone: _waitingTone,
    failing: _failing,
    ...rest
  } = row;
  void _nextRunAt;
  void _lastRun;
  void _runsIn;
  void _waitingLabel;
  void _waitingTone;
  void _failing;
  const failing = schedules.some((activity) => isScheduleFailing(activity));
  return {
    ...rest,
    ...(failing ? { failing: true as const } : {}),
    ...(runsIn ? { runsIn } : {}),
    triggers: [...new Set([row, ...scheduleRows].flatMap((e) => e.triggers))],
    triggerText: `${String(schedules.length)} schedules`,
    ...(attention ? { attention } : {}),
    scheduleProjectIds: [
      ...new Set(
        scheduleRows.map((entry) => entry.projectId ?? WORKFLOW_NO_PROJECT),
      ),
    ],
    enabled: on.length > 0,
    scheduleCounts: { on: on.length, total: schedules.length },
    ...(running
      ? { lastRun: { state: 'running' as const } }
      : latest
        ? { lastRun: latest }
        : {}),
    ...(nextRunAt !== undefined ? { nextRunAt } : {}),
    ...(waitingLabel ? { waitingLabel } : {}),
    ...(creditsWait !== undefined ? { waitingTone: 'attention' as const } : {}),
    actions: row.actions.filter((action) => action !== 'toggle'),
  };
}

export type WorkflowDeletePlan =
  | { ok: true; schedules: readonly ScheduledActivity[] }
  | { ok: false; error: string };

export const WORKFLOW_DELETE_RUNNING =
  'A schedule is running. Delete the workflow after the run finishes.';

export function workflowDeletePlan(
  activity: ScheduledActivity,
  activities: readonly ScheduledActivity[],
  runningActivityIds: ReadonlySet<string>,
): WorkflowDeletePlan {
  const pipelineId = activity.workflowSchedule?.pipelineId;
  if (pipelineId === undefined) return { ok: true, schedules: [activity] };
  const schedules = activities.filter(
    (entry) => entry.workflowSchedule?.pipelineId === pipelineId,
  );
  if (
    schedules.length > 1 &&
    schedules.some((entry) => runningActivityIds.has(entry.id))
  ) {
    return { ok: false, error: WORKFLOW_DELETE_RUNNING };
  }
  return { ok: true, schedules };
}

export function automationRowDeleteOptions(
  activity: Pick<ScheduledActivity, 'workflowSchedule'>,
): { readonly workflow: true } | undefined {
  return activity.workflowSchedule ? { workflow: true } : undefined;
}

export function workflowCallerCount(
  pipelineId: string | undefined,
  pipelines: readonly PipelineInfo[],
): number {
  if (pipelineId === undefined) return 0;
  return (
    pipelines.find(
      (pipeline) => pipeline.source === 'user' && pipeline.id === pipelineId,
    )?.workflowCallers ?? 0
  );
}

export function workflowDeleteMessage({
  scheduleCount,
  running,
  callers,
  deletesWorkflow = false,
}: {
  readonly scheduleCount: number;
  readonly running: boolean;
  readonly callers: number;
  readonly deletesWorkflow?: boolean;
}): string {
  const removes =
    scheduleCount > 1
      ? `Deletes the workflow and its ${String(scheduleCount)} schedules.`
      : deletesWorkflow
        ? 'Deletes the workflow and its schedule.'
        : null;
  const stops =
    scheduleCount <= 1 && running
      ? 'A run is in progress and will be stopped.'
      : null;
  const breaks =
    callers > 0
      ? `${String(callers)} ${callers === 1 ? 'workflow that calls' : 'workflows that call'} it will fail.`
      : null;
  return [removes, stops, breaks, 'This cannot be undone.']
    .filter((sentence) => sentence !== null)
    .join(' ');
}

export function scheduledUserPipeline(
  activity: Pick<ScheduledActivity, 'action' | 'workflowSchedule'>,
  pipelines: readonly PipelineInfo[],
): PipelineInfo | undefined {
  const { action } = activity;
  if (activity.workflowSchedule !== undefined) return undefined;
  if (action.type !== 'worktree_pipeline') return undefined;
  const target = findTargetPipeline(action, pipelines);
  return target?.source === 'user' ? target : undefined;
}

function scheduledUserPipelineIds(
  activities: readonly ScheduledActivity[],
  pipelines: readonly PipelineInfo[],
): Set<string> {
  return new Set(
    activities.flatMap((activity) => {
      const pipeline = scheduledUserPipeline(activity, pipelines);
      return pipeline ? [pipeline.id] : [];
    }),
  );
}

export function projectLibraryRows(
  input: LibraryProjectionInput,
): readonly WorkflowLibraryRow[] {
  const runningActivityIds = automationIdsShownRunning(input.recentRuns);
  const latest = latestExecutions(input.executions);
  const installedRemoteIds =
    input.installedRemoteIds ??
    new Set(
      input.activities.flatMap((activity) =>
        activity.installedFrom ? [activity.installedFrom.remoteId] : [],
      ),
    );
  const pages = workflowPageSchedules(input.activities);
  const folded = new Set<string>();
  const pageRows: WorkflowLibraryRow[] = [];
  for (const [pipelineId, schedules] of pages) {
    const rowActivity = workflowPageRowActivity(schedules);
    if (rowActivity === undefined) continue;
    for (const activity of schedules) folded.add(activity.id);
    const pipeline = input.pipelines.find(
      (candidate) => candidate.source === 'user' && candidate.id === pipelineId,
    );
    pageRows.push({
      ...(schedules.length === 1
        ? projectAutomationRow(rowActivity, runningActivityIds, input)
        : projectWorkflowPageRow(
            schedules,
            rowActivity,
            runningActivityIds,
            input,
          )),
      ...madeByField(pipeline ? pipelineMaker(pipeline, input) : undefined),
      ...changedByField(
        pipeline ? pipelineChanger(pipeline, input) : undefined,
      ),
    });
  }
  const hiddenPipelineIds = new Set([
    ...(input.ownedPipelineIds ?? []),
    ...pages.keys(),
  ]);
  const viewerId = input.viewerId;
  const authorAutomationIds = authorShareRemoteIds(input.activities, viewerId);
  const unownedPipelines = withoutAutomationOwnedPipelines(
    input.pipelines,
    hiddenPipelineIds,
  );
  const authorPipelineIds = authorShareRemoteIds(unownedPipelines, viewerId);
  const listedPipelines = withoutAutomationOwnedPipelines(
    unownedPipelines,
    scheduledUserPipelineIds(input.activities, input.pipelines),
  );
  const pipelines = listedPipelines.filter(
    (pipeline) =>
      !(
        viewerId &&
        pipeline.source === 'shared' &&
        pipeline.createdBy?.id === viewerId &&
        pipeline.remoteId &&
        authorPipelineIds.has(pipeline.remoteId)
      ),
  );
  return [
    ...input.activities
      .filter((activity) => !folded.has(activity.id))
      .map((activity) =>
        projectAutomationRow(activity, runningActivityIds, input),
      ),
    ...pageRows,
    ...input.sharedAutomations
      .filter(
        (share) =>
          !installedRemoteIds.has(share.remoteId) &&
          !(
            viewerId &&
            share.createdById === viewerId &&
            authorAutomationIds.has(share.remoteId)
          ),
      )
      .map((share) => projectSharedAutomationRow(share, input)),
    ...pipelines.map((pipeline) => projectPipelineRow(pipeline, input, latest)),
  ];
}
