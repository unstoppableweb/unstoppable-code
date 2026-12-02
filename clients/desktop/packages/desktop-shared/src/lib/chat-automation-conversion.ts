/**
 * Chat automation conversion (CAN-4551, step 7a): a chat automation's action
 * as an automation-owned global pipeline built from the host steps, and back.
 *
 * Browser-safe; it reads only the model catalog, to keep a Claude interface
 * mode for a Claude model alone. Conversion is lossless or refused: an action
 * whose settings the steps can't carry exactly stays native. Every local ID,
 * attachment and Agent is a pipeline input or an automation model preference,
 * never a YAML literal. Plugin selections go through a plugin collection: one
 * that travels as a shareable ref is one of its YAML defaults, and the rest
 * are the pipeline's preferences on this machine. The prompt stays literal
 * in the YAML (`literal_text`), so sharing, which strips input values, keeps
 * it. A run restriction isn't converted: a valid one is the chat action's own
 * single context, which desktop main checks before it drops it (CAN-5479).
 */
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { parsePipelineAgentAliasRoute } from '@canopy/pipeline-interop/agent-alias-model';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';
import type {
  AgentModelConfig,
  ApprovalMode,
  AutomationAction,
  ChatInterfaceMode,
  ChatTabPluginSelections,
  ScheduledActivity,
  ShareablePluginRef,
} from '../types';
import {
  APP_ADVISOR_PROJECT_ID,
  getProviderForModel,
  isAgentModel,
  resolveKnownModel,
  STANDALONE_CHAT_PROJECT_ID,
} from '../types';
import type {
  Pipeline,
  PipelineAgentModelAliasPreference,
  PipelineInputDef,
  PipelinePluginCollectionPreference,
  PipelinePluginDefault,
  Step,
} from '@canopy/execution-engine/types/pipeline';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import { getPipelinePluginDefaultKey } from '@canopy/execution-engine/pipelines/plugin-collections';
import type { ConfiguredPromptReference } from '@canopy/protocol/configured-prompt-references';
import type {
  ChatAttachmentPromptContext,
  FileReference,
} from '@canopy/agent-transcript/types';
import { parseSendAgentMessageInputs } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { isSharedConnectionWriteList } from './automations';

/** The generated pipeline's only job. */
export const CHAT_AUTOMATION_JOB = 'chat';

const STEP = {
  worktree: 'worktree',
  entry: 'entry',
  send: 'send',
  reply: 'reply',
} as const;

/** The longest wait the reply step allows; the native watcher has no limit. */
const REPLY_TIMEOUT_MINUTES = '720';

/**
 * The automation input that keeps a composer scheduled send's `purpose`
 * through conversion (CAN-5479).
 */
const SCHEDULED_SEND_INPUT = 'purpose';

/**
 * The automation input that keeps the writes a chat automation allowed on its
 * project's shared connections (CAN-6252), as JSON. No step reads it: main
 * reads it for the send step of a run the automation started, and the edit
 * form reads it back, so a converted automation keeps its list.
 */
export const SHARED_CONNECTION_WRITES_INPUT = 'shared_connection_writes';

/** The automation input for an action's allowed writes, if any. */
function sharedConnectionWritesInput(
  action: ChatAutomationAction,
): Record<string, string> {
  return action.sharedConnectionWrites === undefined
    ? {}
    : {
        [SHARED_CONNECTION_WRITES_INPUT]: JSON.stringify(
          action.sharedConnectionWrites,
        ),
      };
}

/**
 * The allowed writes an owned pipeline's automation inputs keep, or
 * `undefined` when they keep none or a list that isn't valid.
 */
export function sharedConnectionWritesFromInputs(
  inputs: Readonly<Record<string, string>> | undefined,
): Record<string, string[]> | undefined {
  const raw = inputs?.[SHARED_CONNECTION_WRITES_INPUT];
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isSharedConnectionWriteList(parsed) ? parsed : undefined;
}

/** A Work Entry title is at most this long (`create-bot-entry`). */
const ENTRY_TITLE_MAX = 200;

/**
 * The model alias an Agent model converts to: the send step can't name an
 * Agent model id, so the automation's model preferences map the alias to the
 * Agent, and the local Agent id stays out of the YAML.
 */
export const CHAT_AUTOMATION_MODEL_ALIAS = 'chat_model';

/**
 * The plugin collection plugin selections convert to (CAN-5479): a selection
 * that travels is one of its YAML defaults, so the workflow shows and shares
 * it; the rest are the pipeline's preferences on this machine, out of the
 * YAML.
 */
export const CHAT_AUTOMATION_PLUGIN_COLLECTION = 'chat_plugins';

/** The owned pipeline's plugin collection preferences on this machine. */
export type ChatAutomationPluginCollectionPreferences = Record<
  string,
  PipelinePluginCollectionPreference
>;

/** An installed skill or plugin a chat automation selects. */
export type ChatPluginSelection =
  | { kind: 'skill'; sourceId: string; skillName: string }
  | { kind: 'plugin'; marketplaceId: string; pluginName: string };

/**
 * A `chat_plugins` default and the selection it stood for when main wrote
 * it, which converting back reads without the plugin catalog.
 */
export interface ChatPluginDefault {
  defaultKey: string;
  selection: ChatPluginSelection;
}

/**
 * The shareable default a selection travels as, or none to keep it local:
 * main answers only for a ref that resolves back to that same selection.
 */
export type ChatPluginPortability = (
  selection: ChatPluginSelection,
) => PipelinePluginDefault | undefined;

/** The automation's model preferences for its owned pipeline's alias. */
export type ChatAutomationModelAliasPreferences = Record<
  string,
  PipelineAgentModelAliasPreference
>;

export type ChatAutomationAction = Extract<
  AutomationAction,
  {
    type:
      | 'worktree_prompt'
      | 'standalone_prompt'
      | 'app_advisor_prompt'
      | 'worktree_session_prompt';
  }
>;

export type ChatAutomationConversionRefusal =
  /** Not one of the four chat actions. */
  | 'not_a_chat_action'
  /**
   * A D4 send (a usage-limit resume or an agent's scheduled send), the Home
   * scheduled task or a legacy standalone chat.
   */
  | 'native_send'
  /** An explicit Agent model route the pipeline alias cannot preserve. */
  | 'agent_route'
  /** Settings D11 refuses for a run an agent's automation starts. */
  | 'agent_settings';

export type ChatAutomationConvertibility =
  | { convertible: true }
  | { convertible: false; reason: ChatAutomationConversionRefusal };

type ConvertibleActivity = Pick<
  ScheduledActivity,
  | 'name'
  | 'action'
  | 'agentAuthor'
  | 'agentScheduledSend'
  | 'targetRequirement'
  | 'installedFrom'
>;

const CHAT_ACTION_TYPES: ReadonlySet<AutomationAction['type']> = new Set<
  AutomationAction['type']
>([
  'worktree_prompt',
  'standalone_prompt',
  'app_advisor_prompt',
  'worktree_session_prompt',
]);

function isChatAutomationAction(
  action: AutomationAction,
): action is ChatAutomationAction {
  return CHAT_ACTION_TYPES.has(action.type);
}

const EXPRESSION = '${{';

/**
 * An expression that evaluates to `${{`. Create steps interpolate their title
 * and group once, so each `${{` written as this comes out as written.
 */
const ESCAPED_EXPRESSION = "${{ '${{' }}";

/**
 * Text a create step interpolates to `text`, exactly. The step editor's
 * sidebar group picker writes a group this way too (CAN-5782).
 */
export function escapeExpressions(text: string): string {
  return text.split(EXPRESSION).join(ESCAPED_EXPRESSION);
}

/** The text an escaped create step input stands for. */
export function unescapeExpressions(text: string): string {
  return text.split(ESCAPED_EXPRESSION).join(EXPRESSION);
}

function selectsPlugins(
  selections: ChatTabPluginSelections | undefined,
): boolean {
  if (!selections) return false;
  return (
    selections.collectionIds.length > 0 ||
    (selections.bundleIds?.length ?? 0) > 0 ||
    selections.skillRefs.length > 0 ||
    selections.pluginRefs.length > 0 ||
    (selections.mcpServerRefs?.length ?? 0) > 0 ||
    (selections.mcpHttpAuthPreferences?.length ?? 0) > 0 ||
    (selections.unresolvedCapabilities?.length ?? 0) > 0
  );
}

/** Whether the action sets what D11 treats as authority over a chat. */
function setsAuthority(action: ChatAutomationAction): boolean {
  return (
    action.model !== undefined ||
    action.approvalMode !== undefined ||
    action.planMode !== undefined ||
    (action.plugins?.length ?? 0) > 0
  );
}

/**
 * Whether the activity's action can become an owned pipeline. The refusals
 * stay native, so they keep today's behavior.
 */
export function convertibleChatAutomation(
  activity: ConvertibleActivity,
): ChatAutomationConvertibility {
  const refuse = (
    reason: ChatAutomationConversionRefusal,
  ): ChatAutomationConvertibility => ({ convertible: false, reason });
  const { action } = activity;
  if (!isChatAutomationAction(action)) return refuse('not_a_chat_action');
  // D4, the Home scheduled task and legacy standalone chats (5c-1, 5c-2). A
  // person's composer scheduled send converts (CAN-5479), keeping its
  // `purpose` as an automation input so the edit form still treats it as
  // composer-authored.
  if (action.type === 'worktree_session_prompt') {
    if (
      action.purpose === 'usage_limit_resume' ||
      activity.agentScheduledSend !== undefined ||
      action.workspaceId === STANDALONE_CHAT_PROJECT_ID
    )
      return refuse('native_send');
  }
  if (action.type === 'worktree_prompt' && action.purpose === 'scheduled_task')
    return refuse('native_send');
  if (
    action.model !== undefined &&
    isAgentModel(action.model) &&
    !parsePipelineAgentAliasRoute({ agent_id: action.model }).ok
  )
    return refuse('agent_route');
  // D11: a send into an existing chat changes no authority (local plugin
  // selections included), and an agent's run takes no plugins through a
  // prompt reference or a file reference nothing contains. A chat an agent's automation creates keeps the plugins,
  // approval mode and Orchestrator model its native action set (CAN-5479):
  // main records them as the owned pipeline's native grant, and honors them
  // only for that automation's run of that exact revision.
  if (activity.agentAuthor !== undefined) {
    if (
      action.promptReferences?.some((reference) => reference.kind === 'plugin')
    )
      return refuse('agent_settings');
    if (
      action.type === 'worktree_session_prompt' &&
      (setsAuthority(action) ||
        selectsPlugins(action.pluginSelections) ||
        (action.fileReferences?.length ?? 0) > 0)
    )
      return refuse('agent_settings');
  }
  return { convertible: true };
}

/**
 * Whether the native send could keep a Claude interface mode: for a Claude
 * model, and for no model or an Agent that inherits one, where the default
 * model decides at run time (desktop main resolves it then).
 */
function mayKeepInterfaceMode(model: string | undefined): boolean {
  if (model === undefined) return true;
  const known = resolveKnownModel(
    parseAgentRouteModelId(model)?.baseModel ?? model,
  );
  const provider = known === undefined ? undefined : getProviderForModel(known);
  return provider === undefined ? isAgentModel(model) : provider === 'claude';
}

/** The send step's settings inputs for an action. */
function settingsInputs(action: ChatAutomationAction): Record<string, string> {
  const config = action.modelConfig;
  const thinking =
    config?.thinkingLevel ??
    ('thinking' in action ? action.thinking : undefined);
  // `fast_mode` carries Regular and Fast, as it always has; only Ultra fast
  // needs `speed`.
  const ultrafast = config?.speed === 'ultrafast';
  const fastMode = ultrafast
    ? undefined
    : config?.speed !== undefined
      ? config.speed === 'fast'
      : config?.fastMode;
  // The native send drops the mode for a chat that isn't Claude's.
  const interfaceMode: ChatInterfaceMode | undefined =
    action.type === 'worktree_prompt' && mayKeepInterfaceMode(action.model)
      ? action.interfaceMode
      : undefined;
  return {
    ...(action.model !== undefined
      ? {
          model: isAgentModel(action.model)
            ? CHAT_AUTOMATION_MODEL_ALIAS
            : action.model,
        }
      : {}),
    ...(thinking !== undefined ? { thinking_effort: thinking } : {}),
    ...(fastMode !== undefined ? { fast_mode: String(fastMode) } : {}),
    ...(ultrafast ? { speed: 'ultrafast' } : {}),
    ...(action.planMode !== undefined
      ? { plan_mode: String(action.planMode) }
      : {}),
    ...(action.approvalMode !== undefined
      ? { approval_mode: action.approvalMode }
      : {}),
    ...((action.plugins?.length ?? 0) > 0
      ? { plugins: JSON.stringify(action.plugins) }
      : {}),
    ...(interfaceMode !== undefined ? { interface_mode: interfaceMode } : {}),
  };
}

/**
 * Send step inputs whose values are local, so they are automation inputs, as
 * target IDs are: a session prompt's composer payload (absolute attachment
 * paths, their prompt contexts, legacy file references and voice input).
 */
const VALUE_INPUTS = [
  'attachment_paths',
  'attachment_prompt_contexts',
  'file_references',
  'input_mode',
] as const;

/** The automation inputs the send step reads with `VALUE_INPUTS`. */
function valueInputs(action: ChatAutomationAction): Record<string, string> {
  const values: Record<string, string> = {};
  if (action.type !== 'worktree_session_prompt') return values;
  if (action.attachmentPaths !== undefined)
    values.attachment_paths = JSON.stringify(action.attachmentPaths);
  if (action.attachmentPromptContexts !== undefined)
    values.attachment_prompt_contexts = JSON.stringify(
      action.attachmentPromptContexts,
    );
  // None sends as no input: an agent's run refuses any file references.
  if ((action.fileReferences?.length ?? 0) > 0)
    values.file_references = JSON.stringify(action.fileReferences);
  if (action.inputMode !== undefined) values.input_mode = action.inputMode;
  return values;
}

/** The action's plugin selections, split by whether they travel. */
interface ChatPluginCollection {
  /** The YAML defaults, in the order the action selects them. */
  defaults: PipelinePluginDefault[];
  /** The selection each default stands for. */
  recorded: ChatPluginDefault[];
  /**
   * The rest, exactly as the preference store keeps them; none when every
   * selection is a default.
   */
  preferences?: ChatAutomationPluginCollectionPreferences;
}

/**
 * The action's plugin collection: a skill or plugin `portable` answers for is
 * a default, everything else (collections, MCP servers, sign-in choices,
 * capabilities not yet installed, local skills and plugins) a preference.
 * None when the action selects nothing.
 */
function chatPluginCollection(
  action: ChatAutomationAction,
  portable: ChatPluginPortability | undefined,
): ChatPluginCollection | undefined {
  if (!action.pluginSelections || !selectsPlugins(action.pluginSelections))
    return undefined;
  const {
    collectionIds,
    skillRefs,
    pluginRefs,
    mcpServerRefs,
    mcpHttpAuthPreferences,
    unresolvedCapabilities,
  } = normalizePluginSelections(action.pluginSelections);
  const defaults: PipelinePluginDefault[] = [];
  const recorded: ChatPluginDefault[] = [];
  /** Whether `selection` stays local: no default, or one already taken. */
  const staysLocal = (selection: ChatPluginSelection): boolean => {
    const ref = portable?.(selection);
    if (ref === undefined) return true;
    const defaultKey = getPipelinePluginDefaultKey(ref);
    // One default can't come back as two selections.
    if (recorded.some((entry) => entry.defaultKey === defaultKey)) return true;
    defaults.push(ref);
    recorded.push({ defaultKey, selection });
    return false;
  };
  const localSkills = skillRefs.filter(({ sourceId, skillName }) =>
    staysLocal({ kind: 'skill', sourceId, skillName }),
  );
  const localPlugins = pluginRefs.filter(({ marketplaceId, pluginName }) =>
    staysLocal({ kind: 'plugin', marketplaceId, pluginName }),
  );
  const local =
    collectionIds.length > 0 ||
    localSkills.length > 0 ||
    localPlugins.length > 0 ||
    (mcpServerRefs?.length ?? 0) > 0 ||
    (mcpHttpAuthPreferences?.length ?? 0) > 0 ||
    (unresolvedCapabilities?.length ?? 0) > 0;
  return {
    defaults,
    recorded,
    ...(local
      ? {
          preferences: {
            [CHAT_AUTOMATION_PLUGIN_COLLECTION]: {
              disabledDefaultKeys: [],
              extraSelections: {
                collectionIds,
                skillRefs: localSkills,
                pluginRefs: localPlugins,
                mcpServerRefs: mcpServerRefs ?? [],
                mcpHttpAuthPreferences: mcpHttpAuthPreferences ?? [],
                ...(unresolvedCapabilities !== undefined
                  ? { unresolvedCapabilities }
                  : {}),
              },
            },
          },
        }
      : {}),
  };
}

/** The prompt, kept literal so the runner never evaluates it. */
function textInputs(action: ChatAutomationAction): Record<string, string> {
  return {
    text: action.prompt,
    literal_text: 'true',
    ...((action.promptReferences?.length ?? 0) > 0
      ? { text_references: JSON.stringify(action.promptReferences) }
      : {}),
  };
}

const input = (name: string): string => `\${{ inputs.${name} }}`;
const output = (step: string, name: string): string =>
  `\${{ steps.${step}.outputs.${name} }}`;

/**
 * The triggers a converted chat automation's pipeline may declare
 * (CAN-5782): Workflow, Manual (`dispatch`), or both, each with the same
 * inputs.
 */
export type ChatAutomationTrigger = 'workflow' | 'dispatch';

/** What a new conversion declares: Workflow and Manual. */
export const CHAT_AUTOMATION_TRIGGERS: readonly ChatAutomationTrigger[] = [
  'workflow',
  'dispatch',
];

/**
 * The chat automation triggers a stored pipeline declares, or `undefined`
 * when it declares neither. A regeneration keeps this set exactly, so it
 * never adds or removes Workflow or Manual; any other trigger it declares is
 * dropped by the regeneration and reads as a hand edit.
 */
export function chatAutomationTriggers(
  pipeline: Pick<Pipeline, 'on'>,
): readonly ChatAutomationTrigger[] | undefined {
  const declared = getTriggerTypes(pipeline.on);
  const triggers = CHAT_AUTOMATION_TRIGGERS.filter((trigger) =>
    declared.includes(trigger),
  );
  return triggers.length > 0 ? triggers : undefined;
}

function triggerInputs(
  names: readonly string[],
  triggers: readonly ChatAutomationTrigger[],
): Pipeline['on'] {
  const on: Partial<
    Record<ChatAutomationTrigger, { inputs: Record<string, PipelineInputDef> }>
  > = {};
  for (const trigger of triggers) {
    const inputs: Record<string, PipelineInputDef> = {};
    for (const name of names) inputs[name] = { required: false };
    on[trigger] = { inputs };
  }
  return on;
}

function replyStep(
  owner: Record<string, string>,
  taskId: string,
  chatId: string,
): Step {
  return {
    id: STEP.reply,
    uses: 'builtin/wait-for-agent-reply',
    with: {
      ...owner,
      task_id: taskId,
      chat_id: chatId,
      message_id: output(STEP.send, 'message_id'),
      reply_timeout_minutes: REPLY_TIMEOUT_MINUTES,
    },
  };
}

function sendStep(
  action: ChatAutomationAction,
  target: Record<string, string>,
  options: { replaceEmptyChat?: boolean; newChat?: boolean } = {},
): Step {
  const values: Record<string, string> = {};
  for (const name of Object.keys(valueInputs(action)))
    values[name] = input(name);
  return {
    id: STEP.send,
    uses: 'builtin/send-agent-message',
    with: {
      ...target,
      ...textInputs(action),
      ...settingsInputs(action),
      ...(selectsPlugins(action.pluginSelections)
        ? { plugin_collection_id: CHAT_AUTOMATION_PLUGIN_COLLECTION }
        : {}),
      ...values,
      ...(options.replaceEmptyChat ? { replace_empty_chat: 'true' } : {}),
      ...(options.newChat ? { new_chat: 'true' } : {}),
    },
  };
}

/** The automation's name, cut to the step's limit, then escaped. */
function entryTitle(name: string): string {
  const title = name.trim();
  return escapeExpressions(
    title.length > ENTRY_TITLE_MAX
      ? `${title.slice(0, ENTRY_TITLE_MAX - 1)}…`
      : title,
  );
}

/**
 * A converted Orchestrator prompt renamed from one of `previousNames` (the
 * names it was saved under), with its create step's title following the new
 * name (CAN-5782). Only a title that still reads as one of those names
 * follows, so a title someone wrote by hand stays; anything else returns
 * `pipeline` itself. `titleName` is the name the title is generated from:
 * the pipeline's own, or the name a save stored when the draft has since
 * been renamed again.
 */
export function retitleChatAutomationEntry(
  pipeline: Pipeline,
  previousNames: readonly string[],
  titleName: string = pipeline.name,
): Pipeline {
  const job = pipeline.jobs[CHAT_AUTOMATION_JOB];
  const [first, ...rest] = job?.steps ?? [];
  const current = first?.with?.title;
  if (
    job === undefined ||
    first === undefined ||
    first.uses !== 'builtin/create-bot-entry' ||
    !previousNames.some((name) => entryTitle(name) === current)
  )
    return pipeline;
  const title = entryTitle(titleName);
  if (title === current || titleName.trim() === '') return pipeline;
  return {
    ...pipeline,
    jobs: {
      ...pipeline.jobs,
      [CHAT_AUTOMATION_JOB]: {
        ...job,
        steps: [{ ...first, with: { ...first.with, title } }, ...rest],
      },
    },
  };
}

/** A create step's `group`, escaped; a stacked worktree takes none. */
function groupInput(name: string | undefined): Record<string, string> {
  return name !== undefined ? { group: escapeExpressions(name) } : {};
}

function steps(
  activity: ConvertibleActivity,
  action: ChatAutomationAction,
): { steps: Step[]; inputs: Record<string, string> } {
  switch (action.type) {
    case 'worktree_prompt': {
      const project = { project_id: input('project_id') };
      if (action.existingWorktreeId !== undefined) {
        const taskId = input('task_id');
        return {
          inputs: {
            project_id: action.workspaceId,
            task_id: action.existingWorktreeId,
          },
          steps: [
            // An existing target's empty tab may be a person's draft, so the
            // native send always opened its own chat; so does each existing
            // Work Entry's below.
            sendStep(
              action,
              { ...project, task_id: taskId },
              { newChat: true },
            ),
            replyStep(project, taskId, output(STEP.send, 'chat_id')),
          ],
        };
      }
      const taskId = output(STEP.worktree, 'task_id');
      return {
        inputs: {
          project_id: action.workspaceId,
          ...(action.baseBranch !== undefined
            ? { base_branch: action.baseBranch }
            : {}),
          ...(action.existingBranch !== undefined
            ? { existing_branch: action.existingBranch }
            : {}),
          ...(action.baseWorktreeId !== undefined
            ? { base_task_id: action.baseWorktreeId }
            : {}),
        },
        steps: [
          {
            id: STEP.worktree,
            uses: 'builtin/create-worktree',
            with: {
              ...project,
              ...(action.baseBranch !== undefined
                ? { base_branch: input('base_branch') }
                : {}),
              ...(action.existingBranch !== undefined
                ? { existing_branch: input('existing_branch') }
                : {}),
              ...(action.baseWorktreeId !== undefined
                ? { base_task_id: input('base_task_id') }
                : {}),
              worktree_setup: 'run',
              // A stacked worktree follows its root's group, so the native
              // action makes no group call for it; one would unstack it.
              ...(action.baseWorktreeId === undefined
                ? groupInput(action.sidebarGroupName)
                : {}),
            },
          },
          sendStep(
            action,
            { ...project, task_id: taskId },
            { replaceEmptyChat: true },
          ),
          replyStep(project, taskId, output(STEP.send, 'chat_id')),
        ],
      };
    }
    case 'standalone_prompt': {
      const project = { project_id: input('project_id') };
      if (action.workEntryId !== undefined) {
        const taskId = input('task_id');
        return {
          inputs: {
            project_id: action.chatProjectId,
            task_id: action.workEntryId,
          },
          steps: [
            sendStep(
              action,
              { ...project, task_id: taskId },
              { newChat: true },
            ),
            replyStep(project, taskId, output(STEP.send, 'chat_id')),
          ],
        };
      }
      const taskId = output(STEP.entry, 'task_id');
      return {
        inputs: { project_id: action.chatProjectId },
        steps: [
          {
            id: STEP.entry,
            uses: 'builtin/create-project-entry',
            with: {
              ...project,
              ...groupInput(action.sidebarGroupName),
            },
          },
          sendStep(
            action,
            { ...project, task_id: taskId },
            { replaceEmptyChat: true },
          ),
          replyStep(project, taskId, output(STEP.send, 'chat_id')),
        ],
      };
    }
    case 'app_advisor_prompt': {
      const bot = { bot_id: input('bot_id') };
      // The converting alias (BOTS-15): no botId is the default Bot.
      const botId = action.botId ?? APP_ADVISOR_BOT_ID;
      if (action.workEntryId !== undefined) {
        const taskId = input('task_id');
        return {
          inputs: { bot_id: botId, task_id: action.workEntryId },
          steps: [
            sendStep(
              action,
              { ...bot, task_id: input('task_id') },
              { newChat: true },
            ),
            replyStep(bot, taskId, output(STEP.send, 'chat_id')),
          ],
        };
      }
      const taskId = output(STEP.entry, 'task_id');
      return {
        inputs: { bot_id: botId },
        steps: [
          {
            id: STEP.entry,
            uses: 'builtin/create-bot-entry',
            with: {
              ...bot,
              title: entryTitle(activity.name),
              ...groupInput(action.sidebarGroupName),
            },
          },
          sendStep(
            action,
            { ...bot, task_id: taskId },
            { replaceEmptyChat: true },
          ),
          replyStep(bot, taskId, output(STEP.send, 'chat_id')),
        ],
      };
    }
    case 'worktree_session_prompt': {
      // A chat in any Bot routes through the bot_id input.
      const sessionBotId = botIdForProjectId(action.workspaceId);
      const owner: Record<string, string> =
        sessionBotId !== null
          ? { bot_id: input('bot_id') }
          : { project_id: input('project_id') };
      const target: Record<string, string> = {
        ...owner,
        task_id: input('task_id'),
        chat_id: input('chat_id'),
      };
      return {
        inputs: {
          ...(sessionBotId !== null
            ? { bot_id: sessionBotId }
            : { project_id: action.workspaceId }),
          task_id: action.worktreeId,
          chat_id: action.chatId,
          // No step reads it; the edit form does, to keep a composer's send
          // read-only, so the reverse restores it (CAN-5479).
          ...(action.purpose === 'scheduled_send'
            ? { [SCHEDULED_SEND_INPUT]: action.purpose }
            : {}),
        },
        steps: [
          sendStep(action, target),
          replyStep(owner, input('task_id'), input('chat_id')),
        ],
      };
    }
  }
}

export interface ChatAutomationToPipelineOptions {
  /**
   * Which selections travel as defaults; without it every selection is a
   * preference on this machine.
   */
  portable?: ChatPluginPortability;
  /**
   * The triggers the pipeline declares (CAN-5782); without it, both
   * Workflow and Manual. A regeneration passes the stored set, and a shared
   * conversion passes Manual alone, which curated records still require.
   */
  triggers?: readonly ChatAutomationTrigger[];
}

/**
 * The owned pipeline for a convertible activity, the automation's inputs and
 * model preferences for it, and the pipeline's plugin collection preferences
 * on this machine with the selection each default stands for. Throws for an
 * activity `convertibleChatAutomation` refuses.
 */
export function chatAutomationToPipeline(
  activity: ConvertibleActivity,
  options: ChatAutomationToPipelineOptions = {},
): {
  pipeline: Pipeline;
  inputs: Record<string, string>;
  modelAliasPreferences?: ChatAutomationModelAliasPreferences;
  pluginCollectionPreferences?: ChatAutomationPluginCollectionPreferences;
  pluginDefaults?: ChatPluginDefault[];
} {
  const verdict = convertibleChatAutomation(activity);
  if (!verdict.convertible)
    throw new Error(`This automation can't convert (${verdict.reason}).`);
  const { action } = activity;
  if (!isChatAutomationAction(action))
    throw new Error("This automation can't convert (not_a_chat_action).");
  const built = steps(activity, action);
  const inputs = {
    ...built.inputs,
    ...valueInputs(action),
    ...sharedConnectionWritesInput(action),
  };
  const agent = isAgentModel(action.model) ? action.model : undefined;
  const plugins = chatPluginCollection(action, options.portable);
  return {
    pipeline: {
      name: activity.name,
      scope: 'global',
      on: triggerInputs(
        Object.keys(inputs),
        options.triggers ?? CHAT_AUTOMATION_TRIGGERS,
      ),
      ...(agent !== undefined
        ? {
            model_aliases: [
              { id: CHAT_AUTOMATION_MODEL_ALIAS, name: 'Chat agent' },
            ],
          }
        : {}),
      ...(plugins !== undefined
        ? {
            plugin_collections: [
              {
                id: CHAT_AUTOMATION_PLUGIN_COLLECTION,
                name: 'Chat plugins',
                defaults: plugins.defaults,
              },
            ],
          }
        : {}),
      jobs: { [CHAT_AUTOMATION_JOB]: { steps: built.steps } },
    },
    inputs,
    ...(agent !== undefined
      ? {
          modelAliasPreferences: {
            [CHAT_AUTOMATION_MODEL_ALIAS]: { mode: 'agent', agent_id: agent },
          },
        }
      : {}),
    ...(plugins?.preferences !== undefined
      ? { pluginCollectionPreferences: plugins.preferences }
      : {}),
    ...(plugins !== undefined && plugins.recorded.length > 0
      ? { pluginDefaults: plugins.recorded }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// The reverse: an owned pipeline back to its chat action.
// ---------------------------------------------------------------------------

/** Placeholders for the send step's targets, which hold expressions. */
const TARGET_PLACEHOLDERS: Readonly<Record<string, string>> = {
  project_id: 'project',
  bot_id: 'bot',
  task_id: 'task',
  chat_id: 'chat',
};

/** A well-formed Bot ID stored on a pipeline input, else undefined. */
function inputBotId(value: string | undefined): BotId | undefined {
  return value !== undefined && isBotId(value) ? value : undefined;
}

/** The alias field for a Bot input; the default Bot stays implicit. */
function aliasBotFields(botId: BotId): { botId?: BotId } {
  return botId === APP_ADVISOR_BOT_ID ? {} : { botId };
}

function stringWith(step: Step | undefined): Record<string, string> | null {
  if (!step) return null;
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(step.with ?? {})) {
    if (typeof value !== 'string') return null;
    values[key] = value;
  }
  return values;
}

/** The Agent an automation's model preferences map the chat alias to. */
function aliasAgent(
  pipeline: Pipeline,
  preferences: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (
    !pipeline.model_aliases?.some(
      (alias) => alias.id === CHAT_AUTOMATION_MODEL_ALIAS,
    )
  )
    return undefined;
  const preference: unknown = preferences?.[CHAT_AUTOMATION_MODEL_ALIAS];
  if (typeof preference !== 'object' || preference === null) return undefined;
  const mode: unknown = Reflect.get(preference, 'mode');
  const agentId: unknown = Reflect.get(preference, 'agent_id');
  if (mode !== 'agent' || typeof agentId !== 'string') return undefined;
  const parsed = parsePipelineAgentAliasRoute({
    agent_id: agentId,
    base: Reflect.get(preference, 'base'),
  });
  return parsed.ok ? parsed.route : undefined;
}

/** Compare the effective route, not its embedded versus structured spelling. */
function canonicalChatModelPreferences(
  pipeline: Pipeline,
  preferences: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  const route = aliasAgent(pipeline, preferences);
  const preference = preferences?.[CHAT_AUTOMATION_MODEL_ALIAS];
  if (!route || typeof preference !== 'object' || preference === null)
    return preferences ?? {};
  const fields: Record<string, unknown> = Object.fromEntries(
    Object.entries(preference).filter(([key]) => key !== 'base'),
  );
  return {
    ...preferences,
    [CHAT_AUTOMATION_MODEL_ALIAS]: { ...fields, agent_id: route },
  };
}

/** What converting back reads of a pipeline's plugin collection. */
interface ChatPluginState {
  /** The pipeline's `chat_plugins` defaults. */
  defaults: readonly PipelinePluginDefault[];
  /** The selection main recorded for each default. */
  recorded: readonly ChatPluginDefault[];
  /** The collection preferences: the pipeline's on this machine, or a legacy automation's. */
  preferences: Readonly<Record<string, unknown>> | undefined;
}

/** The selection a default stands for, if main recorded one. */
function recordedSelection(
  state: ChatPluginState,
  ref: PipelinePluginDefault,
): ChatPluginSelection | undefined {
  const defaultKey = getPipelinePluginDefaultKey(ref);
  return state.recorded.find((entry) => entry.defaultKey === defaultKey)
    ?.selection;
}

/** The selections a preference's extras hold, or `null` when it isn't one. */
function preferenceExtras(
  preferences: Readonly<Record<string, unknown>> | undefined,
): ChatTabPluginSelections | null | undefined {
  const preference: unknown = preferences?.[CHAT_AUTOMATION_PLUGIN_COLLECTION];
  if (preference === undefined) return undefined;
  if (typeof preference !== 'object' || preference === null) return null;
  const extras: unknown = Reflect.get(preference, 'extraSelections');
  if (typeof extras !== 'object' || extras === null) return null;
  return normalizePluginSelections(extras);
}

/**
 * The chat's selections: each default's recorded selection, then the
 * preferences' extras. `undefined` when nothing is selected, as after the
 * editor removed the last default; `null` when a default has no recorded
 * selection, as after a hand edit.
 */
function collectionSelections(
  state: ChatPluginState,
): ChatTabPluginSelections | null | undefined {
  const skillRefs: ChatTabPluginSelections['skillRefs'] = [];
  const pluginRefs: ChatTabPluginSelections['pluginRefs'] = [];
  for (const ref of state.defaults) {
    const selection = recordedSelection(state, ref);
    if (selection === undefined) return null;
    if (selection.kind === 'skill')
      skillRefs.push({
        sourceId: selection.sourceId,
        skillName: selection.skillName,
      });
    else
      pluginRefs.push({
        marketplaceId: selection.marketplaceId,
        pluginName: selection.pluginName,
      });
  }
  const extras = preferenceExtras(state.preferences);
  if (extras === null) return null;
  const { mcpServerRefs, mcpHttpAuthPreferences, ...rest } = extras ?? {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
  };
  // The store keeps an empty list; the action had none.
  const selections: ChatTabPluginSelections = {
    ...rest,
    skillRefs: [...skillRefs, ...rest.skillRefs],
    pluginRefs: [...pluginRefs, ...rest.pluginRefs],
    ...((mcpServerRefs?.length ?? 0) > 0 ? { mcpServerRefs } : {}),
    ...((mcpHttpAuthPreferences?.length ?? 0) > 0
      ? { mcpHttpAuthPreferences }
      : {}),
  };
  return selectsPlugins(selections) ? selections : undefined;
}

/** The action fields the send step carries, through the step's own parser. */
function sendFields(
  send: Record<string, string>,
  inputs: Readonly<Record<string, string>>,
  plugins: ChatPluginState,
): {
  prompt: string;
  promptReferences?: ConfiguredPromptReference[];
  model?: string;
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  plugins?: ShareablePluginRef[];
  pluginSelections?: ChatTabPluginSelections;
  interfaceMode?: ChatInterfaceMode;
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  fileReferences?: FileReference[];
  inputMode?: 'typed' | 'voice';
} | null {
  const values: Record<string, string> = { ...send };
  for (const [key, placeholder] of Object.entries(TARGET_PLACEHOLDERS))
    if (key in values) values[key] = placeholder;
  // A value input reads its automation input, exactly as generated.
  for (const name of VALUE_INPUTS) {
    if (!(name in values)) continue;
    const value = inputs[name];
    if (values[name] !== input(name) || value === undefined) return null;
    values[name] = value;
  }
  const parsed = parseSendAgentMessageInputs(values);
  if (!parsed.ok || parsed.value.text.kind !== 'inline') return null;
  const { pluginCollectionId } = parsed.value;
  const settings = { ...parsed.value.settings };
  if (pluginCollectionId !== undefined) {
    const selections = collectionSelections(plugins);
    if (
      pluginCollectionId !== CHAT_AUTOMATION_PLUGIN_COLLECTION ||
      selections === null
    )
      return null;
    if (selections !== undefined) settings.pluginSelections = selections;
  }
  const modelConfig: AgentModelConfig = {
    ...(settings.thinkingEffort !== undefined
      ? { thinkingLevel: settings.thinkingEffort }
      : {}),
    ...(settings.fastMode !== undefined
      ? {
          speed: settings.fastMode ? 'fast' : 'standard',
          fastMode: settings.fastMode,
        }
      : {}),
    ...(settings.speed !== undefined
      ? { speed: settings.speed, fastMode: settings.speed === 'fast' }
      : {}),
  };
  const composer = parsed.value;
  return {
    prompt: parsed.value.text.text,
    ...(parsed.value.textReferences !== undefined
      ? { promptReferences: parsed.value.textReferences }
      : {}),
    ...(settings.model !== undefined ? { model: settings.model } : {}),
    ...(Object.keys(modelConfig).length > 0 ? { modelConfig } : {}),
    ...(settings.planMode !== undefined ? { planMode: settings.planMode } : {}),
    ...(settings.approvalMode !== undefined
      ? { approvalMode: settings.approvalMode }
      : {}),
    ...(settings.plugins !== undefined ? { plugins: settings.plugins } : {}),
    ...(settings.pluginSelections !== undefined
      ? { pluginSelections: settings.pluginSelections }
      : {}),
    ...(settings.interfaceMode !== undefined
      ? { interfaceMode: settings.interfaceMode }
      : {}),
    ...(composer.attachmentPaths !== undefined
      ? { attachmentPaths: composer.attachmentPaths }
      : {}),
    ...(composer.attachmentPromptContexts !== undefined
      ? { attachmentPromptContexts: composer.attachmentPromptContexts }
      : {}),
    ...(composer.fileReferences !== undefined
      ? { fileReferences: composer.fileReferences }
      : {}),
    ...(composer.inputMode !== undefined
      ? { inputMode: composer.inputMode }
      : {}),
  };
}

/** The candidate action and name an owned pipeline's shape describes. */
function candidate(
  pipeline: Pipeline,
  inputs: Readonly<Record<string, string>>,
  isCoworkProject: (projectId: string) => boolean,
  modelAliasPreferences: Readonly<Record<string, unknown>> | undefined,
  plugins: ChatPluginState,
): { name: string; action: AutomationAction } | null {
  const job = pipeline.jobs[CHAT_AUTOMATION_JOB];
  if (!job) return null;
  const [first] = job.steps;
  const send = stringWith(job.steps.find((step) => step.id === STEP.send));
  const firstWith = stringWith(first);
  if (!first || !send || !firstWith) return null;
  const fields = sendFields(send, inputs, plugins);
  if (!fields) return null;
  if (fields.model === CHAT_AUTOMATION_MODEL_ALIAS) {
    const agent = aliasAgent(pipeline, modelAliasPreferences);
    if (agent === undefined) return null;
    fields.model = agent;
  }
  const {
    interfaceMode,
    attachmentPaths,
    attachmentPromptContexts,
    fileReferences,
    inputMode,
    ...common
  } = fields;
  const composer = {
    ...(attachmentPaths !== undefined ? { attachmentPaths } : {}),
    ...(attachmentPromptContexts !== undefined
      ? { attachmentPromptContexts }
      : {}),
    ...(fileReferences !== undefined ? { fileReferences } : {}),
    ...(inputMode !== undefined ? { inputMode } : {}),
  };
  // Only a session prompt carries a composer payload.
  if (
    first.uses !== 'builtin/send-agent-message' &&
    Object.keys(composer).length > 0
  )
    return null;
  const group =
    firstWith.group !== undefined
      ? { sidebarGroupName: unescapeExpressions(firstWith.group) }
      : {};
  const name = pipeline.name;
  switch (first.uses) {
    case 'builtin/create-worktree':
      if (inputs.project_id === undefined) return null;
      return {
        name,
        action: {
          type: 'worktree_prompt',
          workspaceId: inputs.project_id,
          ...(inputs.base_branch !== undefined
            ? { baseBranch: inputs.base_branch }
            : {}),
          ...(inputs.existing_branch !== undefined
            ? { existingBranch: inputs.existing_branch }
            : {}),
          ...(inputs.base_task_id !== undefined
            ? { baseWorktreeId: inputs.base_task_id }
            : {}),
          ...group,
          ...common,
          ...(interfaceMode !== undefined ? { interfaceMode } : {}),
        },
      };
    case 'builtin/create-project-entry':
      if (inputs.project_id === undefined) return null;
      return {
        name,
        action: {
          type: 'standalone_prompt',
          chatProjectId: inputs.project_id,
          ...group,
          ...common,
        },
      };
    case 'builtin/create-bot-entry': {
      // A malformed Bot input has no native form.
      const botId = inputBotId(inputs.bot_id ?? APP_ADVISOR_BOT_ID);
      if (botId === undefined) return null;
      // The title is the automation's name, cut to the step's limit.
      return {
        name:
          firstWith.title !== undefined
            ? unescapeExpressions(firstWith.title)
            : name,
        action: {
          type: 'app_advisor_prompt',
          ...aliasBotFields(botId),
          ...group,
          ...common,
        },
      };
    }
    case 'builtin/send-agent-message': {
      const taskId = inputs.task_id;
      if (taskId === undefined) return null;
      const sendBotId = inputBotId(inputs.bot_id);
      if (inputs.bot_id !== undefined && sendBotId === undefined) return null;
      if (inputs.chat_id !== undefined)
        return {
          name,
          action: {
            type: 'worktree_session_prompt',
            workspaceId:
              sendBotId !== undefined
                ? projectIdForBotId(sendBotId)
                : (inputs.project_id ?? ''),
            worktreeId: taskId,
            chatId: inputs.chat_id,
            ...common,
            ...composer,
            ...(inputs[SCHEDULED_SEND_INPUT] === 'scheduled_send'
              ? { purpose: 'scheduled_send' as const }
              : {}),
          },
        };
      if (sendBotId !== undefined)
        return {
          name,
          action: {
            type: 'app_advisor_prompt',
            ...aliasBotFields(sendBotId),
            workEntryId: taskId,
            ...common,
          },
        };
      if (inputs.project_id === undefined) return null;
      return isCoworkProject(inputs.project_id)
        ? {
            name,
            action: {
              type: 'standalone_prompt',
              chatProjectId: inputs.project_id,
              workEntryId: taskId,
              ...common,
            },
          }
        : {
            name,
            action: {
              type: 'worktree_prompt',
              workspaceId: inputs.project_id,
              existingWorktreeId: taskId,
              ...common,
              ...(interfaceMode !== undefined ? { interfaceMode } : {}),
            },
          };
    }
    default:
      return null;
  }
}

/** Structural equality for JSON-shaped values, ignoring key order. */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    return (
      left.length === right.length &&
      left.every((value, index) => sameJson(value, right[index]))
    );
  }
  if (
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    left === null ||
    right === null
  )
    return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        sameJson(Reflect.get(left, key), Reflect.get(right, key)),
    )
  );
}

/**
 * CAN-5479's next save upgrades an Orchestrator workflow that was generated
 * before its reply step existed. Only the old generated shape matches.
 */
function matchesPreReplyOrchestratorPipeline(
  generated: Pipeline,
  existing: Pipeline,
  action: AutomationAction,
): boolean {
  // Default Bot only: this upgrades legacy Orchestrator workflows, which
  // predate custom Bots.
  const defaultBotPrompt =
    action.type === 'app_advisor_prompt' &&
    (action.botId === undefined || action.botId === APP_ADVISOR_BOT_ID);
  const defaultBotSession =
    action.type === 'worktree_session_prompt' &&
    action.workspaceId === APP_ADVISOR_PROJECT_ID;
  if (!defaultBotPrompt && !defaultBotSession) return false;
  const job = generated.jobs[CHAT_AUTOMATION_JOB];
  if (!job || !job.steps.some((step) => step.id === STEP.reply)) return false;
  const legacy: Pipeline = {
    ...generated,
    jobs: {
      ...generated.jobs,
      [CHAT_AUTOMATION_JOB]: {
        ...job,
        steps: job.steps.filter((step) => step.id !== STEP.reply),
      },
    },
  };
  return sameJson(legacy, existing);
}

/**
 * The preferences without a `chat_plugins` entry that changes nothing, which
 * the Run dialog can save; the converter writes none.
 */
function withoutEmptyChatPreference(
  preferences: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  if (preferences === undefined) return {};
  const preference: unknown = preferences[CHAT_AUTOMATION_PLUGIN_COLLECTION];
  if (typeof preference !== 'object' || preference === null) return preferences;
  const disabled: unknown = Reflect.get(preference, 'disabledDefaultKeys');
  const extras = preferenceExtras(preferences);
  if (
    !Array.isArray(disabled) ||
    disabled.length > 0 ||
    extras === null ||
    selectsPlugins(extras)
  )
    return preferences;
  const rest = { ...preferences };
  delete rest[CHAT_AUTOMATION_PLUGIN_COLLECTION];
  return rest;
}

/**
 * `pipeline` without an empty `chat_plugins` collection and the step inputs
 * that name it.
 */
function withoutEmptyChatCollection(pipeline: Pipeline): Pipeline {
  const collections = pipeline.plugin_collections ?? [];
  const chat = collections.find(
    (collection) => collection.id === CHAT_AUTOMATION_PLUGIN_COLLECTION,
  );
  if (chat === undefined || chat.defaults.length > 0) return pipeline;
  const { plugin_collections: _collections, ...rest } = pipeline;
  void _collections;
  const remaining = collections.filter((collection) => collection !== chat);
  const jobs: Pipeline['jobs'] = {};
  for (const [id, job] of Object.entries(pipeline.jobs))
    jobs[id] = {
      ...job,
      steps: job.steps.map((step) => {
        if (
          step.with?.plugin_collection_id !== CHAT_AUTOMATION_PLUGIN_COLLECTION
        )
          return step;
        const { plugin_collection_id: _id, ...inputs } = step.with;
        void _id;
        return { ...step, with: inputs };
      }),
    };
  return {
    ...rest,
    ...(remaining.length > 0 ? { plugin_collections: remaining } : {}),
    jobs,
  };
}

/** What {@link ownedPipelineToChatAction} reads besides the pipeline's content. */
export interface OwnedChatPipelineState {
  /** The automation's `modelAliasPreferences`, which name its Agent. */
  modelAliasPreferences?: Readonly<Record<string, unknown>>;
  /**
   * The pipeline's plugin collection preferences on this machine; a legacy
   * automation's own `pluginCollectionPreferences` instead, when it has them.
   */
  pluginCollectionPreferences?: Readonly<Record<string, unknown>>;
  /** The selections main recorded for the pipeline's `chat_plugins` defaults. */
  pluginDefaults?: readonly ChatPluginDefault[];
}

/**
 * The chat action an owned pipeline was generated from, or `null` when the
 * pipeline no longer has a shape the converter produces (a hand edit, for
 * example). The candidate is regenerated and must match exactly.
 * `isCoworkProject` tells an existing Work Entry from an existing worktree,
 * whose pipelines are the same.
 */
export function ownedPipelineToChatAction(
  pipeline: Pipeline,
  inputs: Readonly<Record<string, string>>,
  isCoworkProject: (projectId: string) => boolean,
  state: OwnedChatPipelineState = {},
): ChatAutomationAction | null {
  const { modelAliasPreferences } = state;
  const pluginCollectionPreferences = withoutEmptyChatPreference(
    state.pluginCollectionPreferences,
  );
  const plugins: ChatPluginState = {
    defaults:
      pipeline.plugin_collections?.find(
        (collection) => collection.id === CHAT_AUTOMATION_PLUGIN_COLLECTION,
      )?.defaults ?? [],
    recorded: state.pluginDefaults ?? [],
    preferences: pluginCollectionPreferences,
  };
  const found = candidate(
    pipeline,
    inputs,
    isCoworkProject,
    modelAliasPreferences,
    plugins,
  );
  if (!found || !isChatAutomationAction(found.action)) return null;
  const writes = sharedConnectionWritesFromInputs(inputs);
  const action: ChatAutomationAction =
    writes === undefined
      ? found.action
      : { ...found.action, sharedConnectionWrites: writes };
  const activity = { name: found.name, action };
  if (!convertibleChatAutomation(activity).convertible) return null;
  // Each selection travels as the default it was read from, so the
  // regenerated defaults are the stored ones unless someone changed them.
  // The converter never writes `required`, so a default that sets it is a
  // hand edit a regeneration would otherwise drop.
  // CAN-5782: Manual, Workflow or both read back alike; a pipeline that
  // declares neither regenerates with both and reads as a hand edit.
  const triggers = chatAutomationTriggers(pipeline);
  const regenerated = chatAutomationToPipeline(activity, {
    ...(triggers !== undefined ? { triggers } : {}),
    portable: (selection) => {
      const stored = plugins.defaults.find((ref) => {
        const recorded = recordedSelection(plugins, ref);
        return recorded !== undefined && sameJson(recorded, selection);
      });
      if (stored === undefined) return undefined;
      const { required, ...ref } = stored;
      void required;
      return ref;
    },
  });
  // The pipeline's name is the automation's own; everything else must match,
  // so any hand edit (a step, env, defaults, a model or plugin collection
  // preference) keeps the pipeline as it is. A collection the editor emptied
  // is the chat's choice of no plugins, which regenerates without it.
  const comparedPipeline: Pipeline = {
    ...(found.action.pluginSelections === undefined
      ? withoutEmptyChatCollection(pipeline)
      : pipeline),
    name: regenerated.pipeline.name,
  };
  return (sameJson(regenerated.pipeline, comparedPipeline) ||
    matchesPreReplyOrchestratorPipeline(
      regenerated.pipeline,
      comparedPipeline,
      found.action,
    )) &&
    sameJson(regenerated.inputs, inputs) &&
    sameJson(
      canonicalChatModelPreferences(
        pipeline,
        regenerated.modelAliasPreferences,
      ),
      canonicalChatModelPreferences(pipeline, modelAliasPreferences),
    ) &&
    sameJson(
      regenerated.pluginCollectionPreferences ?? {},
      pluginCollectionPreferences,
    )
    ? action
    : null;
}
