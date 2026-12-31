import type {
  AppAdvisorWatcherSummary,
  AutomationAction,
  ScheduledActivity,
  ScheduledActivityAddedBy,
} from '@canopy/desktop-shared/types';
import {
  enumerateAutomationOccurrences,
  getNextAutomationTriggerRun,
} from '@canopy/desktop-shared/lib/automations';
import {
  pipelineAutomationTaskId,
  pipelineAutomationWorkspaceId,
  resolveAutomationPipelineTarget,
} from '@canopy/desktop-shared/lib/automation-pipeline-target';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import {
  workflowTargetsBot,
  type WorkflowTarget,
} from '@canopy/pipeline-interop/workflow-target';
import type { RunFeedInput } from '@/lib/workflows/run-feed';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import {
  workflowScheduleDestination,
  workflowScheduleNextRun,
  workflowScheduleStop,
} from '@canopy/desktop-shared/lib/workflow-schedule-destination';

export interface AutomationsPanelScope {
  projectId: string;
  worktreeId: string;
  worktreeOnly: boolean;
  bots?: AutomationsPanelBotRules;
}

export interface AutomationsPanelBotRules {
  readonly targetOf: (
    activity: ScheduledActivity,
  ) => WorkflowTarget | undefined;
  readonly workflowMakerOf?: (
    activity: ScheduledActivity,
  ) => ScheduledActivityAddedBy | undefined;
  readonly view: 'runs-in' | 'made-by';
}

function activityMaker(
  activity: ScheduledActivity,
  bots: AutomationsPanelBotRules,
): ScheduledActivityAddedBy | undefined {
  return activity.addedBy ?? bots.workflowMakerOf?.(activity);
}

function scopeBotId(scope: AutomationsPanelScope): string | null {
  return scope.bots === undefined ? null : botIdForProjectId(scope.projectId);
}

export const UPCOMING_SOON_WINDOW_MS = 10 * 60 * 1000;
export const UPCOMING_MIN_ENTRIES = 5;
export const UPCOMING_MAX_OCCURRENCES_PER_ACTIVITY = 20;
export const RUNS_MAX_ROWS = 50;

export function automationActionWorkspaceId(
  action: AutomationAction,
): string | undefined {
  switch (action.type) {
    case 'worktree_prompt':
    case 'worktree_session_prompt':
      return action.workspaceId;
    case 'worktree_pipeline':
      return pipelineAutomationWorkspaceId(action);
    case 'standalone_prompt':
      return action.chatProjectId;
    case 'pipeline_execution_resume':
      return action.projectId;
    case 'app_advisor_prompt':
      return undefined;
  }
}

export function automationActionWorktreeId(
  action: AutomationAction,
): string | undefined {
  switch (action.type) {
    case 'worktree_prompt':
      return action.existingWorktreeId;
    case 'worktree_session_prompt':
      return action.worktreeId;
    case 'worktree_pipeline':
      return pipelineAutomationTaskId(action);
    case 'pipeline_execution_resume':
      return action.worktreeId;
    case 'app_advisor_prompt':
    case 'standalone_prompt':
      return undefined;
  }
}

function ownedGlobalWorkflowInputs(
  activity: ScheduledActivity,
): Readonly<Record<string, string>> | undefined {
  const stored = activity.ownedPipeline?.storedAction;
  if (stored?.type !== 'worktree_pipeline') return undefined;
  return resolveAutomationPipelineTarget(stored)?.kind === 'global'
    ? stored.inputs
    : undefined;
}

function activityWorkspaceId(activity: ScheduledActivity): string | undefined {
  const destination = workflowScheduleDestination(activity);
  if (destination?.kind === 'chat_action')
    return automationActionWorkspaceId(destination.action);
  if (destination?.kind === 'inputs') return destination.projectId;
  return (
    automationActionWorkspaceId(activity.action) ??
    ownedGlobalWorkflowInputs(activity)?.project_id
  );
}

function activityWorktreeId(activity: ScheduledActivity): string | undefined {
  const destination = workflowScheduleDestination(activity);
  if (destination?.kind === 'chat_action')
    return automationActionWorktreeId(destination.action);
  if (destination?.kind === 'inputs') return destination.taskId;
  return (
    automationActionWorktreeId(activity.action) ??
    ownedGlobalWorkflowInputs(activity)?.task_id
  );
}

function activityMatchesOwnScope(
  activity: ScheduledActivity,
  scope: AutomationsPanelScope,
): boolean {
  if (activityWorkspaceId(activity) !== scope.projectId) {
    return false;
  }
  if (!scope.worktreeOnly) return true;
  return activityWorktreeId(activity) === scope.worktreeId;
}

function activityMatchesScope(
  activity: ScheduledActivity,
  scope: AutomationsPanelScope,
): boolean {
  const bots = scope.bots;
  const botId = scopeBotId(scope);
  if (bots !== undefined && botId !== null) {
    if (bots.view === 'made-by') {
      const maker = activityMaker(activity, bots);
      return maker?.kind === 'bot' && maker.botId === botId;
    }
    return (
      activityMatchesOwnScope(activity, scope) ||
      workflowTargetsBot(bots.targetOf(activity), botId)
    );
  }
  if (activityMatchesOwnScope(activity, scope)) return true;
  if (bots === undefined || scope.worktreeOnly) return false;
  if (bots.targetOf(activity)?.kind !== 'bot') return false;
  const maker = activityMaker(activity, bots);
  return maker?.kind === 'agent' && maker.projectId === scope.projectId;
}

export function filterActivitiesForScope(
  activities: ScheduledActivity[],
  scope: AutomationsPanelScope,
): ScheduledActivity[] {
  return activities.filter((activity) => activityMatchesScope(activity, scope));
}

export function watcherTargetWorkspaceId(
  watcher: AppAdvisorWatcherSummary,
): string | undefined {
  const target = watcher.target;
  switch (target.kind) {
    case 'scheduled_wakeup':
    case 'command_watch':
      return watcher.destination.projectId;
    case 'worktree_chat':
    case 'standalone_chat':
    case 'worktree_chat_scope':
    case 'standalone_chat_project':
    case 'worktree_pipeline':
    case 'worktree_hook':
      return target.projectId;
    case 'automation':
    case 'github_workflow_runs':
    case 'github_pull_requests':
      return undefined;
  }
}

export function watcherTargetWorktreeId(
  watcher: AppAdvisorWatcherSummary,
): string | undefined {
  const target = watcher.target;
  switch (target.kind) {
    case 'scheduled_wakeup':
    case 'command_watch':
      return watcher.destination.worktreeId;
    case 'worktree_chat':
    case 'worktree_chat_scope':
    case 'worktree_pipeline':
    case 'worktree_hook':
      return target.worktreeId;
    case 'standalone_chat':
    case 'standalone_chat_project':
    case 'automation':
    case 'github_workflow_runs':
    case 'github_pull_requests':
      return undefined;
  }
}

function watcherMatchesScope(
  watcher: AppAdvisorWatcherSummary,
  scope: AutomationsPanelScope,
  activitiesById: ReadonlyMap<string, ScheduledActivity>,
): boolean {
  if (watcher.target.kind === 'automation') {
    const activity = activitiesById.get(watcher.target.automationId);
    return activity ? activityMatchesScope(activity, scope) : false;
  }
  if (scope.bots?.view === 'made-by' && scopeBotId(scope) !== null)
    return false;
  if (watcherTargetWorkspaceId(watcher) !== scope.projectId) {
    return false;
  }
  if (!scope.worktreeOnly) return true;
  return watcherTargetWorktreeId(watcher) === scope.worktreeId;
}

export function panelRunFeedPredicates(
  scope: AutomationsPanelScope,
  activities: readonly ScheduledActivity[],
): Pick<
  RunFeedInput,
  'activityInScope' | 'orphanRunInScope' | 'executionInScope' | 'watcherInScope'
> {
  const activitiesById = new Map(
    activities.map((activity) => [activity.id, activity]),
  );
  const inScope = (
    workspaceId: string | undefined,
    worktreeId: string | undefined,
  ): boolean =>
    !(scope.bots?.view === 'made-by' && scopeBotId(scope) !== null) &&
    workspaceId === scope.projectId &&
    (!scope.worktreeOnly || worktreeId === scope.worktreeId);
  return {
    activityInScope: (activity) => activityMatchesScope(activity, scope),
    orphanRunInScope: (run) =>
      inScope(
        run.result?.projectId ?? run.target?.workspaceId,
        run.result?.worktreeId ?? run.target?.worktreeId,
      ),
    executionInScope: (execution) =>
      inScope(execution.project_id, execution.worktree_id),
    watcherInScope: (watcher) =>
      (watcher.status === 'fired' || watcher.status === 'delivery_failed') &&
      watcherMatchesScope(watcher, scope, activitiesById),
  };
}

export function filterWatchersForScope(
  watchers: AppAdvisorWatcherSummary[],
  scope: AutomationsPanelScope,
  activities: ScheduledActivity[] = [],
): AppAdvisorWatcherSummary[] {
  const activitiesById = new Map(
    activities.map((activity) => [activity.id, activity]),
  );
  return watchers.filter((watcher) =>
    watcherMatchesScope(watcher, scope, activitiesById),
  );
}

export interface UpcomingEntry {
  key: string;
  activity: ScheduledActivity;
  occursAt: Date;
  withinSoonWindow: boolean;
}

export function buildUpcomingEntries(
  activities: ScheduledActivity[],
  now: Date,
): UpcomingEntry[] {
  const runnable = activities.filter(
    (activity) => workflowScheduleStop(activity) === undefined,
  );
  const soonBoundary = now.getTime() + UPCOMING_SOON_WINDOW_MS;
  const { occurrences } = enumerateAutomationOccurrences(runnable, {
    rangeStart: now,
    rangeEnd: new Date(soonBoundary + 1),
    maxOccurrencesPerActivity: UPCOMING_MAX_OCCURRENCES_PER_ACTIVITY,
  });
  const entries: UpcomingEntry[] = occurrences.map((occurrence) => ({
    key: occurrence.key,
    activity: occurrence.activity,
    occursAt: occurrence.occursAt,
    withinSoonWindow: true,
  }));

  if (entries.length >= UPCOMING_MIN_ENTRIES) return entries;

  const lastOccurrenceByActivity = new Map<string, Date>();
  for (const occurrence of occurrences) {
    lastOccurrenceByActivity.set(occurrence.activity.id, occurrence.occursAt);
  }
  const candidates = runnable
    .filter((activity) => activity.enabled)
    .map((activity) => {
      const cursor =
        lastOccurrenceByActivity.get(activity.id) ??
        new Date(now.getTime() - 1);
      return {
        activity,
        occursAt: getNextAutomationTriggerRun(activity.schedule, cursor),
      };
    });

  while (entries.length < UPCOMING_MIN_ENTRIES) {
    let nextIndex = -1;
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]?.occursAt;
      if (!candidate) continue;
      const current =
        nextIndex >= 0 ? candidates[nextIndex]?.occursAt : undefined;
      if (!current || candidate.getTime() < current.getTime()) {
        nextIndex = index;
      }
    }
    if (nextIndex < 0) break;

    const candidate = candidates[nextIndex];
    if (!candidate?.occursAt) break;
    entries.push({
      key: `${candidate.activity.id}:${candidate.occursAt.getTime()}`,
      activity: candidate.activity,
      occursAt: candidate.occursAt,
      withinSoonWindow: candidate.occursAt.getTime() <= soonBoundary,
    });
    candidate.occursAt = getNextAutomationTriggerRun(
      candidate.activity.schedule,
      candidate.occursAt,
    );
  }
  return entries;
}

export function getAutomationNextRun(
  activity: ScheduledActivity,
  now: Date,
): Date | null {
  return workflowScheduleNextRun(activity, now);
}

export type LibraryTypeFilter =
  | 'all'
  | 'automations'
  | 'pipelines'
  | 'watchers';

export type LibraryRow =
  | { kind: 'automation'; activity: ScheduledActivity }
  | { kind: 'pipeline'; pipeline: PipelineInfo }
  | { kind: 'watcher'; watcher: AppAdvisorWatcherSummary };

export function buildLibraryRows(input: {
  activities: readonly ScheduledActivity[];
  pipelines: readonly PipelineInfo[];
  watchers: readonly AppAdvisorWatcherSummary[];
  typeFilter: LibraryTypeFilter;
  search: string;
}): LibraryRow[] {
  const needle = input.search.trim().toLowerCase();
  const matches = (name: string): boolean =>
    needle.length === 0 || name.toLowerCase().includes(needle);
  const shows = (kind: Exclude<LibraryTypeFilter, 'all'>): boolean =>
    input.typeFilter === 'all' || input.typeFilter === kind;
  const rows: LibraryRow[] = [];
  if (shows('automations')) {
    for (const activity of input.activities) {
      if (matches(activity.name)) rows.push({ kind: 'automation', activity });
    }
  }
  if (shows('pipelines')) {
    for (const pipeline of input.pipelines) {
      if (pipeline.source === 'project' && matches(pipeline.name)) {
        rows.push({ kind: 'pipeline', pipeline });
      }
    }
  }
  if (shows('watchers')) {
    for (const watcher of input.watchers) {
      if (matches(watcher.label)) rows.push({ kind: 'watcher', watcher });
    }
  }
  return rows;
}
