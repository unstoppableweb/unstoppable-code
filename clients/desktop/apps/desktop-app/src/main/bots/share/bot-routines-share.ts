/**
 * The routines a shared Bot carries (CAN-9528): the Bot's chat routines,
 * each a prompt the Bot gets on a repeating schedule.
 *
 * A routine that names something on this computer, or that a copy could not
 * run the same way, stays behind and is listed with its reason:
 *
 * - `project-target`: it posts into one task or chat of the Bot, including
 *   a scheduled message to one of the Bot's chats.
 * - `if-command`: it runs only when a local command says so.
 * - `one-time`: it runs once, so there is nothing to repeat for others.
 * - `workflow`: it runs a workflow that targets the Bot, through its
 *   `bot_id` input or a Start chat step, and Rule W below can't carry it.
 *
 * Rule W (CAN-9550): a workflow routine travels as its workflow's text,
 * inline, with that text's hash and the names (never the values) of the
 * inputs the routine sets. It is collected only when the listing carries
 * the stored text the authorized target read returned for this Bot
 * (`workflowText`), the routine sets `bot_id` to this Bot, and each field
 * of its action passes `WORKFLOW_ACTION_FIELDS`. Whether a copy can run it
 * is the install gate's call (`checkSharedBotWorkflowRoutine`), which the
 * document builder asks.
 *
 * - `agent-limits`: an agent wrote the workflow or its schedule, so its runs
 *   keep that agent's limits. The copy's would run without them (Rule P).
 *   The person's own save of the workflow takes it over.
 *
 * Rule O: a chat routine stored as its own pipeline (as the routine form
 * saves one) is a chat routine here only when the authorized workflow
 * target read names the Bot, the pipeline is exactly what its chat action
 * generates (`chatEditable`: no hand edit, no other schedule runs it), no
 * agent's grant runs it, its triggers let it fire, and that chat action is
 * a prompt to the Bot. Its chat action then takes every check below, in
 * the same order as a native one. Anything else stays `workflow`.
 *
 * A message scheduled from the composer to one of the Bot's chats keeps its
 * marker (`purpose: 'scheduled_send'`) when it is stored as its own
 * pipeline, so it is listed as a message, not as a workflow. A scheduled
 * message, in either stored form, that runs once is `one-time`; one that
 * repeats is `project-target`.
 * - `needs-plugin`: its prompt mentions a plugin. Add installs no plugins
 *   (Rule M), so the copy could not resolve the mention.
 * - `plan-only`: it runs in plan mode. A shared routine has no plan-mode
 *   setting, so the copy would run it in act mode (Rule P).
 * - `approval-mode`: it pins its own tool approvals. A shared routine has no
 *   approval setting, so the copy would fall back to the app's (Rule P).
 *
 * Rule P: every field of the chat action is in `CHAT_ACTION_FIELDS`, as
 * carried, carried only when the Plugins box is ticked, safely dropped (the
 * copy's run can only be narrower), or excluding the routine when set (the
 * copy's run could be wider). The table is typed over every key of the
 * action, so a new field fails to compile until it is classified here.
 *
 * Whether a copy's app would accept a collected routine (models, mentions,
 * schedules that never run) is the install gate's call, and the limit of
 * routines one shared Bot may carry (`too-many`) counts only routines the
 * gate accepts (Rule G); the document builder applies both, in that order.
 */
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

/**
 * Why a plugin stays out. `local-only`: it has no source another computer
 * can be told. `not-in-catalog`: this computer's cached plugin catalog
 * doesn't have it (never refreshed, unreadable, a failed refresh or a
 * removed marketplace), so its source isn't known. `not-set-up`: it was
 * picked but never installed.
 */
export type SharedBotPluginExclusionReason =
  | 'local-only'
  | 'not-in-catalog'
  | 'not-set-up';

export interface SharedBotPluginExclusion {
  readonly label: string;
  readonly reason: SharedBotPluginExclusionReason;
}

export interface CollectedBotRoutineExclusion {
  /** The schedule's id: two routines may share a name and reason. */
  readonly id: string;
  readonly label: string;
  readonly reason: SharedBotRoutineExclusionReason;
}

/** A routine as the share sends it, with the plugins it could not carry. */
export interface CollectedBotRoutine {
  readonly routine: SharedBotRoutine;
  readonly excludedPlugins: readonly SharedBotPluginExclusion[];
}

export interface CollectedBotRoutines {
  readonly routines: CollectedBotRoutine[];
  readonly excluded: CollectedBotRoutineExclusion[];
}

/**
 * A schedule as Share lists it: a workflow's `target` is the authorized
 * workflow-target projection's answer, when it found one, and an owned
 * pipeline's `ownedPipeline` and `workflowSchedule` are the app's
 * exact-match projection of it, made only after that target names a Bot.
 * `action` stays the stored one.
 */
export type ShareListedActivity = ScheduledActivity & {
  readonly target?: WorkflowTarget;
  /**
   * Rule W: the stored workflow text, only from the target read that
   * authorized it, and only when that read named a Bot.
   */
  readonly workflowText?: string;
  /** The stored workflow's author can't be told, so Rule W keeps it behind. */
  readonly workflowAuthorUnknown?: boolean;
};

export interface CollectShareableBotRoutinesDependencies {
  /** Every schedule as stored, with Rule O's inputs. */
  listActivities: () => Promise<readonly ShareListedActivity[]>;
  /**
   * The Share dialog's Plugins choice. Off, no routine carries a plugin,
   * skill or repository reference either.
   */
  includePlugins: boolean;
  /**
   * Portable refs for a routine's local selections and the portable refs it
   * already stores, and what stays out.
   */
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

/** A scheduled message to one of the Bot's chats. */
function isBotChatMessage(action: AutomationAction, botId: BotId): boolean {
  return (
    action.type === 'worktree_session_prompt' &&
    botIdForProjectId(action.workspaceId) === botId
  );
}

/**
 * A composer-scheduled message to one of the Bot's chats stored as its own
 * pipeline: the conversion keeps the composer's marker and the Bot input.
 */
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

/** A scheduled message runs once or posts into one of the Bot's chats. */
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

/**
 * Rule O, its one place: the chat action an owned pipeline stands for, when
 * it may share as a chat routine.
 */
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

/**
 * A workflow that targets the Bot: its `bot_id` input or Start chat step,
 * including a chat routine stored as its own pipeline that Rule O refused.
 */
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

/**
 * Rule P: what a shared routine does with each field of its chat action.
 * `carry` goes into the shared routine; `carry-with-plugins` does too, but
 * only when the Plugins box is ticked, and is dropped otherwise; `drop` is
 * left out because losing it only narrows the copy's run; `exclude` keeps
 * the routine behind with a reason when the field is set, because losing it
 * would widen the run.
 */
const CHAT_ACTION_FIELDS = {
  type: 'carry',
  // The copy's routine runs for the copy's Bot.
  botId: 'carry',
  workEntryId: { exclude: projectTarget },
  // No group only changes where each run's chat is listed.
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
  // `model`, `modelConfig` and `thinking` travel as one `modelConfig`.
  model: 'carry',
  modelConfig: 'carry',
  thinking: 'carry',
  // Both, as a run uses both. Portable references only (`sharedPlugins`);
  // the others are listed as Not included. Plugins off, none travel: the copy's run has fewer.
  pluginSelections: 'carry-with-plugins',
  plugins: 'carry-with-plugins',
  // Absent allows no writes, so the copy's run can only write less.
  sharedConnectionWrites: 'drop',
  approvalMode: {
    exclude: (action: ChatAction): ExclusionReason =>
      action.approvalMode === undefined ? null : 'approval-mode',
  },
} satisfies Record<keyof ChatAction, ChatActionFieldRule>;

/**
 * Rule W: what a shared workflow routine does with each field of its
 * action. `carry` is read into what travels (the text by `pipelineId`, the
 * input names); `drop` stays behind because it is inert for a global run
 * or applies only to keys the gate refuses; `keep-workflow` keeps the
 * routine behind as `workflow` when the check fails. Typed over every key,
 * so a new field fails to compile until it is classified here.
 */
const WORKFLOW_ACTION_FIELDS = {
  type: 'carry',
  pipelineId: 'carry',
  // Only a stored definition: a project file or shared install names
  // something on this computer or on a server.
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
  // A Bot's routine runs with no project, as the copy's will.
  target: {
    keep: (action: WorkflowAction): boolean => action.target?.kind === 'global',
  },
  workspaceId: 'drop',
  baseWorktreeId: 'drop',
  repoId: 'drop',
  pipelineName: 'drop',
  // Names only; the gate checks each is declared.
  inputs: 'carry',
  // The gate refuses `plugin_collections`, `model_aliases` and `model`.
  pluginCollectionPreferences: 'drop',
  modelAliasPreferences: 'drop',
  // The copy's agent steps use its person's default model.
  modelConfig: 'drop',
} satisfies Record<
  keyof WorkflowAction,
  'carry' | 'drop' | { readonly keep: (action: WorkflowAction) => boolean }
>;

/**
 * Rule W, its one place: the workflow routine a schedule shares as, or the
 * reason it stays behind.
 */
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
  // Whose limits a run keeps, as the run resolves them. A bundled workflow
  // has no author; a stored one whose author can't be told stays behind.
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
      // The copy sets `bot_id` to its own id; no value ever travels.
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
  // Rule P `carry-with-plugins`: the Plugins choice applies to routines too.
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

/** Name order, then id, so one Bot always shares the same list. */
function byName(left: ShareListedActivity, right: ShareListedActivity): number {
  return (
    left.name.localeCompare(right.name) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

/**
 * Every candidate routine, in name order, and the ones that stay behind.
 * The limit is not applied here: refused routines must take no slots.
 */
export async function collectShareableBotRoutines(
  botId: BotId,
  dependencies: CollectShareableBotRoutinesDependencies,
): Promise<CollectedBotRoutines> {
  const routines: CollectedBotRoutine[] = [];
  const excluded: CollectedBotRoutineExclusion[] = [];
  const activities = [...(await dependencies.listActivities())].sort(byName);
  for (const activity of activities) {
    const { id, name: label } = activity;
    // Before the workflow check: a converted message also has `bot_id`.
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
