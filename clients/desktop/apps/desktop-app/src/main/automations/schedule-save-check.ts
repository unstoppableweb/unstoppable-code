import {
  scheduleRunEvent,
  scheduleTriggerStop,
} from '@canopy/desktop-shared/lib/schedule-run-event';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import {
  getNormalizedTriggerInputDefs,
  resolvePipelineInputs,
} from '@canopy/execution-engine/node/pipelines/executor';
import {
  getTriggerInputDefs,
  getTriggerTypes,
  type Pipeline,
  type PipelineInputDef,
} from '@canopy/execution-engine/types/pipeline';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { scheduleBotGroupConflict } from '@canopy/desktop-shared/lib/schedule-bot-group';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';

export type ScheduleSaveRefusal =
  | { readonly kind: 'blocked'; readonly message: string }
  | {
      readonly kind: 'needs_confirmation';
      readonly message: string;
      readonly scheduleIds: readonly string[];
    };

const quoted = (activity: ScheduledActivity): string => `“${activity.name}”`;

export function saveChangesScheduleTriggers(
  previous: Pipeline,
  next: Pipeline,
): boolean {
  const before = getTriggerTypes(previous.on);
  const after = getTriggerTypes(next.on);
  const removes = (type: 'dispatch' | 'workflow'): boolean =>
    before.includes(type) && !after.includes(type);
  return (
    scheduleRunEvent(after) !== scheduleRunEvent(before) ||
    removes('dispatch') ||
    removes('workflow')
  );
}

export function isSourcelessProjectSchedule(
  activity: ScheduledActivity,
  pipelineId: string,
): boolean {
  const { action } = activity;
  return (
    activity.enabled &&
    action.type === 'worktree_pipeline' &&
    action.pipelineId === pipelineId &&
    action.pipelineSource === undefined &&
    action.target?.kind !== 'global' &&
    action.workspaceId !== undefined
  );
}

export function scheduleSaveRefusal(
  activities: readonly ScheduledActivity[],
  pipelineId: string,
  previous: Pipeline,
  next: Pipeline,
  confirmed: readonly string[] | undefined,
  pendingInputs: Readonly<Record<string, Record<string, string>>> = {},
  findsProjectPipeline: ReadonlySet<string> = new Set(),
): ScheduleSaveRefusal | null {
  const enabled = activities.filter((activity) => {
    const { action } = activity;
    if (
      !activity.enabled ||
      action.type !== 'worktree_pipeline' ||
      action.pipelineId !== pipelineId
    )
      return false;
    if (action.pipelineSource === 'user') return true;
    return (
      action.pipelineSource === undefined &&
      !(
        isSourcelessProjectSchedule(activity, pipelineId) &&
        findsProjectPipeline.has(activity.id)
      )
    );
  });
  if (enabled.length === 0) return null;
  const botGrouped = enabled.filter(
    (activity) =>
      activity.action.type === 'worktree_pipeline' &&
      scheduleBotGroupConflict(
        next,
        new Map(
          Object.entries(
            pendingInputs[activity.id] ?? activity.action.inputs ?? {},
          ),
        ),
      ) !== undefined,
  );
  if (botGrouped.length > 0)
    return {
      kind: 'blocked',
      message: `${listed(botGrouped)} ${botGrouped.length === 1 ? 'runs' : 'run'} in a custom Bot, but this workflow adds ${botGrouped.length === 1 ? 'its' : 'their'} tasks to a sidebar group, which only ${ORCHESTRATOR_LABEL} tasks can join. Pick ${ORCHESTRATOR_LABEL} as ${botGrouped.length === 1 ? 'its' : 'their'} Bot first.`,
    };
  if (!saveChangesScheduleTriggers(previous, next)) return null;
  const after = getTriggerTypes(next.on);
  const event = scheduleRunEvent(after);
  if (event === 'unsupported')
    return {
      kind: 'blocked',
      message: `This change leaves no Manual or Workflow trigger, so ${scheduleCount(enabled.length)} couldn't run. Keep one of them, or turn the schedules off first.`,
    };
  const agentStops = enabled.filter(
    (activity) =>
      scheduleTriggerStop(after, activity.agentAuthor !== undefined) !==
      undefined,
  );
  const declared = executorInputDefs(next, event);
  const broken = enabled.flatMap((activity) => {
    if (
      activity.action.type !== 'worktree_pipeline' ||
      agentStops.includes(activity)
    )
      return [];
    try {
      resolvePipelineInputs(
        declared,
        pendingInputs[activity.id] ?? activity.action.inputs,
      );
      return [];
    } catch {
      return [activity];
    }
  });
  if (broken.length > 0)
    return {
      kind: 'blocked',
      message: `${listed(broken)} ${broken.length === 1 ? 'uses an input' : 'use inputs'} the ${event === 'workflow' ? 'Workflow' : 'Manual'} trigger wouldn't accept after this change. Update ${broken.length === 1 ? 'its inputs' : 'their inputs'} or the trigger's first.`,
    };
  const stoppingIds = agentStops.map((activity) => activity.id).sort();
  const confirmedIds = [...(confirmed ?? [])].sort();
  if (
    agentStops.length > 0 &&
    (confirmedIds.length !== stoppingIds.length ||
      confirmedIds.some((id, index) => id !== stoppingIds[index]))
  )
    return {
      kind: 'needs_confirmation',
      message: `${listed(agentStops)} ${agentStops.length === 1 ? 'was' : 'were'} created by an agent and would stop running, because an agent's schedules need a Manual trigger.`,
      scheduleIds: stoppingIds,
    };
  return null;
}

export function executorInputDefs(
  pipeline: Pipeline,
  event: 'dispatch' | 'workflow',
): Record<string, PipelineInputDef> {
  let normalized: ReturnType<typeof normalizePipeline>;
  try {
    normalized = normalizePipeline(pipeline);
  } catch {
    return getTriggerInputDefs(pipeline.on, event) ?? {};
  }
  return getNormalizedTriggerInputDefs(normalized, event) ?? {};
}

function scheduleCount(count: number): string {
  return count === 1 ? '1 schedule' : `${String(count)} schedules`;
}

function listed(activities: readonly ScheduledActivity[]): string {
  const names = activities.slice(0, 3).map(quoted);
  const more = activities.length - names.length;
  return more > 0
    ? `${names.join(', ')} and ${String(more)} more`
    : names.length === 2
      ? `${names[0]} and ${names[1]}`
      : names.join(', ');
}
