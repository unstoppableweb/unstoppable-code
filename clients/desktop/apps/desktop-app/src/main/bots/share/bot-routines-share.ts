import type { SharedBotRoutine } from '@canopy/protocol/bots';
import { sha256Hex } from '@canopy/protocol/capability-files';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import {
  workflowTargetsBot,
  type WorkflowTarget,
} from '@canopy/pipeline-interop/workflow-target';
import { sharedPromptModelConfig } from '@canopy/desktop-shared/lib/automation-sharing';
import type {
  AutomationAction,
  ChatTabPluginSelections,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';

export type SharedBotRoutineExclusionReason =
  | 'project-target'
  | 'if-command'
  | 'one-time'
  | 'workflow'
  | 'agent-limits'
  | 'needs-plugin'
  | 'plan-only'
  | 'approval-mode'
  | 'too-many';

export type SharedBotPluginExclusionReason =
  | 'local-only'
  | 'not-in-catalog'
  | 'not-set-up';

export interface SharedBotPluginExclusion {
  readonly label: string;
  readonly reason: SharedBotPluginExclusionReason;
}

export interface CollectedBotRoutineExclusion {
  readonly id: string;
  readonly label: string;
  readonly reason: SharedBotRoutineExclusionReason;
}

export interface CollectedBotRoutine {
  readonly routine: SharedBotRoutine;
  readonly excludedPlugins: readonly SharedBotPluginExclusion[];
}

export interface CollectedBotRoutines {
  readonly routines: CollectedBotRoutine[];
  readonly excluded: CollectedBotRoutineExclusion[];
}

export type ShareListedActivity = ScheduledActivity & {
  readonly target?: WorkflowTarget;
  readonly workflowText?: string;
  readonly workflowAuthorUnknown?: boolean;
};

export interface CollectShareableBotRoutinesDependencies {
  listActivities: () => Promise<readonly ShareListedActivity[]>;
  includePlugins: boolean;
  sharedPlugins: (
    selections: ChatTabPluginSelections | undefined,
    stored: readonly ShareablePluginRef[],
  ) => Promise<{
    plugins: ShareablePluginRef[];
    excluded: SharedBotPluginExclusion[];
  }>;
}

type ChatAction = Extract<AutomationAction, { type: 'app_advisor_prompt' }>;
type WorkflowAction = Extract<AutomationAction, { type: 'worktree_pipeline' }>;

function isBotChatMessage(action: AutomationAction, botId: BotId): boolean {
  return (
    action.type === 'worktree_session_prompt' &&
    botIdForProjectId(action.workspaceId) === botId
  );
}

function isConvertedBotChatMessage(
  action: AutomationAction,
  botId: BotId,
): boolean {
  return (
    action.type === 'worktree_pipeline' &&
    action.inputs?.purpose === 'scheduled_send' &&
    action.inputs.bot_id === botId &&
    action.inputs.chat_id !== undefined
  );
}

function botChatMessageReason(
  activity: ScheduledActivity,
): SharedBotRoutineExclusionReason {
  return activity.schedule.kind === 'cron' ? 'project-target' : 'one-time';
}

function chatActionFor(
  action: AutomationAction,
  botId: BotId,
): ChatAction | null {
  return action.type === 'app_advisor_prompt' && action.botId === botId
    ? action
    : null;
}

function ownedChatActionFor(
  activity: ShareListedActivity,
  botId: BotId,
): ChatAction | null {
  const owned = activity.ownedPipeline;
  if (
    activity.action.type !== 'worktree_pipeline' ||
    owned === undefined ||
    owned.chatAction === undefined ||
    !owned.chatEditable ||
    owned.agentGranted === true ||
    activity.workflowSchedule?.triggerStop !== undefined ||
    !workflowTargetsBot(activity.target, botId)
  )
    return null;
  return chatActionFor(owned.chatAction, botId);
}

function isWorkflowFor(activity: ShareListedActivity, botId: BotId): boolean {
  const { action } = activity;
  return (
    action.type === 'worktree_pipeline' &&
    (action.inputs?.bot_id === botId ||
      workflowTargetsBot(activity.target, botId))
  );
}

type ExclusionReason = SharedBotRoutineExclusionReason | null;

type ChatActionFieldRule =
  | 'carry'
  | 'drop'
  | 'carry-with-plugins'
  | { readonly exclude: (action: ChatAction) => ExclusionReason };

const projectTarget = (action: ChatAction): ExclusionReason =>
  action.workEntryId === undefined ? null : 'project-target';

const CHAT_ACTION_FIELDS = {
  type: 'carry',
  botId: 'carry',
  workEntryId: { exclude: projectTarget },
  sidebarGroupName: 'drop',
  prompt: 'carry',
  promptReferences: {
    exclude: (action: ChatAction): ExclusionReason =>
      (action.promptReferences ?? []).some((ref) => ref.kind === 'plugin')
        ? 'needs-plugin'
        : null,
  },
  planMode: {
    exclude: (action: ChatAction): ExclusionReason =>
      action.planMode === true ? 'plan-only' : null,
  },
  model: 'carry',
  modelConfig: 'carry',
  thinking: 'carry',
  pluginSelections: 'carry-with-plugins',
  plugins: 'carry-with-plugins',
  sharedConnectionWrites: 'drop',
  approvalMode: {
    exclude: (action: ChatAction): ExclusionReason =>
      action.approvalMode === undefined ? null : 'approval-mode',
  },
} satisfies Record<keyof ChatAction, ChatActionFieldRule>;

const WORKFLOW_ACTION_FIELDS = {
  type: 'carry',
  pipelineId: 'carry',
  pipelineSource: {
    keep: (action: WorkflowAction): boolean =>
      action.pipelineSource === 'user' || action.pipelineSource === 'bundled',
  },
  projectPipelineFilename: {
    keep: (action: WorkflowAction): boolean =>
      action.projectPipelineFilename === undefined,
  },
  sharedPipeline: {
    keep: (action: WorkflowAction): boolean =>
      action.sharedPipeline === undefined,
  },
  target: {
    keep: (action: WorkflowAction): boolean => action.target?.kind === 'global',
  },
  workspaceId: 'drop',
  baseWorktreeId: 'drop',
  repoId: 'drop',
  pipelineName: 'drop',
  inputs: 'carry',
  pluginCollectionPreferences: 'drop',
  modelAliasPreferences: 'drop',
  modelConfig: 'drop',
} satisfies Record<
  keyof WorkflowAction,
  'carry' | 'drop' | { readonly keep: (action: WorkflowAction) => boolean }
>;

async function workflowRoutineFor(
  activity: ShareListedActivity,
  botId: BotId,
): Promise<SharedBotRoutine | SharedBotRoutineExclusionReason> {
  const { action, workflowText, schedule } = activity;
  if (
    action.type !== 'worktree_pipeline' ||
    workflowText === undefined ||
    !workflowTargetsBot(activity.target, botId) ||
    action.inputs?.bot_id !== botId
  )
    return 'workflow';
  if ((activity.ifCommand ?? '').trim().length > 0) return 'if-command';
  if (schedule.kind !== 'cron') return 'one-time';
  for (const rule of Object.values(WORKFLOW_ACTION_FIELDS))
    if (typeof rule !== 'string' && !rule.keep(action)) return 'workflow';
  if (
    action.pipelineSource === 'user' &&
    (!activity.workflowSchedule || activity.workflowAuthorUnknown === true)
  )
    return 'workflow';
  if (
    activity.workflowSchedule?.agentOrigin ??
    activity.agentAuthor !== undefined
  )
    return 'agent-limits';
  return {
    id: activity.id,
    name: activity.name,
    schedule: {
      kind: 'cron',
      expression: schedule.expression,
      timezone: 'local',
    },
    action: {
      kind: 'workflow',
      pipeline: {
        source: 'inline',
        rawPipeline: workflowText,
        pipelineContentHash: await sha256Hex(
          new TextEncoder().encode(workflowText),
        ),
      },
      inputNames: Object.keys(action.inputs)
        .filter((name) => name !== 'bot_id')
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    },
  };
}

function exclusionReason(
  activity: ScheduledActivity,
  action: ChatAction,
): ExclusionReason {
  const target = projectTarget(action);
  if (target !== null) return target;
  if ((activity.ifCommand ?? '').trim().length > 0) return 'if-command';
  if (activity.schedule.kind !== 'cron') return 'one-time';
  for (const rule of Object.values(CHAT_ACTION_FIELDS)) {
    if (typeof rule === 'string') continue;
    const reason = rule.exclude(action);
    if (reason !== null) return reason;
  }
  return null;
}

async function sharedRoutine(
  activity: ShareListedActivity,
  action: ChatAction,
  expression: string,
  dependencies: CollectShareableBotRoutinesDependencies,
): Promise<CollectedBotRoutine> {
  const resolved = !dependencies.includePlugins
    ? { plugins: [], excluded: [] }
    : await dependencies.sharedPlugins(
        action.pluginSelections,
        action.plugins ?? [],
      );
  const modelConfig = sharedPromptModelConfig(action);
  return {
    routine: {
      id: activity.id,
      name: activity.name,
      schedule: { kind: 'cron', expression, timezone: 'local' },
      action: {
        kind: 'chat',
        prompt: action.prompt,
        ...(action.promptReferences === undefined
          ? {}
          : { promptReferences: action.promptReferences }),
        ...(modelConfig === undefined ? {} : { modelConfig }),
        plugins: resolved.plugins,
      },
    },
    excludedPlugins: resolved.excluded,
  };
}

function byName(left: ShareListedActivity, right: ShareListedActivity): number {
  return (
    left.name.localeCompare(right.name) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

export async function collectShareableBotRoutines(
  botId: BotId,
  dependencies: CollectShareableBotRoutinesDependencies,
): Promise<CollectedBotRoutines> {
  const routines: CollectedBotRoutine[] = [];
  const excluded: CollectedBotRoutineExclusion[] = [];
  const activities = [...(await dependencies.listActivities())].sort(byName);
  for (const activity of activities) {
    const { id, name: label } = activity;
    if (
      isBotChatMessage(activity.action, botId) ||
      isConvertedBotChatMessage(activity.action, botId)
    ) {
      excluded.push({ id, label, reason: botChatMessageReason(activity) });
      continue;
    }
    const owned = ownedChatActionFor(activity, botId);
    if (owned === null && isWorkflowFor(activity, botId)) {
      const workflow = await workflowRoutineFor(activity, botId);
      if (typeof workflow === 'string')
        excluded.push({ id, label, reason: workflow });
      else routines.push({ routine: workflow, excludedPlugins: [] });
      continue;
    }
    const action = owned ?? chatActionFor(activity.action, botId);
    if (action === null) continue;
    const reason = exclusionReason(activity, action);
    const { schedule } = activity;
    if (reason !== null || schedule.kind !== 'cron') {
      excluded.push({ id, label, reason: reason ?? 'one-time' });
      continue;
    }
    routines.push(
      await sharedRoutine(activity, action, schedule.expression, dependencies),
    );
  }
  return { routines, excluded };
}
