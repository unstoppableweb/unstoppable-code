/**
 * The Start chat layout's model (CAN-7836 phase 04): what a
 * `builtin/send-agent-message` step posts, where, and in which chat, read
 * from its inputs and written back one coupled edit at a time, so the
 * action's own checks (`parseSendAgentMessageInputs`) always accept the
 * result. Pure: no host, no React.
 */
import { APPROVAL_MODES } from '@canopy/protocol/approval-policy';
import {
  askAnAgentPromptFileResolvesBlank,
  isWorkflowInputExpression,
  setWorkflowStepInput,
  type AskAnAgentEdit,
  type WorkflowStepInputs,
  type WorkflowStepInputValue,
} from './ask-an-agent-setup';

/** The inputs the Start chat layout edits; every other one is in More inputs. */
export const START_CHAT_INPUTS = [
  'project_id',
  'bot_id',
  'task_id',
  'chat_id',
  'new_chat',
  'text',
  'text_file',
  'literal_text',
  'model',
  'thinking_effort',
  'plan_mode',
  'approval_mode',
] as const;
export type StartChatInput = (typeof START_CHAT_INPUTS)[number];

/**
 * Where the step posts. Posts to picks them; set by an expression (an
 * earlier step's output), More inputs edits them instead.
 */
export const START_CHAT_DESTINATION_INPUTS: readonly string[] = [
  'project_id',
  'bot_id',
  'task_id',
  'chat_id',
];

/** The approval modes a step can set, as the action reads them. */
export const START_CHAT_APPROVAL_MODES = APPROVAL_MODES;

/** Inputs that only an existing chat takes (the action's `COMPOSER_INPUTS`). */
const CHAT_ONLY_INPUTS = [
  'attachments',
  'attachment_paths',
  'attachment_prompt_contexts',
  'file_references',
  'input_mode',
] as const;

/** Inputs a Run in switch writes or clears: an expression in one stops it. */
const RUN_IN_INPUTS = [
  'chat_id',
  'new_chat',
  'mode',
  'interface_mode',
  'replace_empty_chat',
] as const;

export type StartChatEdit = AskAnAgentEdit;

export type StartChatValue =
  | { readonly kind: 'unset' }
  | { readonly kind: 'value'; readonly value: string }
  /** An expression (`${{ inputs.bot_id }}`), filled in when the step runs. */
  | { readonly kind: 'expression'; readonly text: string };

/** Where the step posts: a project, or the Orchestrator (`bot_id`). */
export type StartChatTarget =
  | { readonly kind: 'unset' }
  | { readonly kind: 'project'; readonly id: StartChatValue }
  | { readonly kind: 'bot'; readonly id: StartChatValue };

/**
 * Which chat a run posts to: a new one each run (`new_chat`), one picked
 * (`chat_id`), or the action's default for neither, which posts to the
 * task's empty chat when it has one, or a new one.
 */
export type StartChatRunIn =
  | { readonly kind: 'new' }
  /** `new_chat` set by an expression: decided when the step runs. */
  | { readonly kind: 'expression'; readonly text: string }
  | { readonly kind: 'existing'; readonly chat: StartChatValue }
  | { readonly kind: 'default'; readonly reusesEmpty: boolean };

export interface StartChatSetupModel {
  readonly target: StartChatTarget;
  readonly task: StartChatValue;
  readonly runIn: StartChatRunIn;
  /** The action reads a non-blank `text_file` and ignores `text`. */
  readonly messageSource: 'inline' | 'file';
  readonly text: string;
  readonly textFile: string;
  /** `literal_text`: the message's `${{ }}` text is sent as written. */
  readonly literal: StartChatValue;
  /** `text_references` are offsets into the message text. */
  readonly hasReferences: boolean;
  readonly model: StartChatValue;
  readonly thinking: StartChatValue;
  readonly planMode: StartChatValue;
  readonly approvalMode: StartChatValue;
  /** A plugin collection the step uses, which excludes plugin selections. */
  readonly usesPluginCollection: boolean;
}

function readValue(value: WorkflowStepInputValue | undefined): StartChatValue {
  if (value === undefined) return { kind: 'unset' };
  const text = String(value);
  if (text.trim() === '') return { kind: 'unset' };
  if (isWorkflowInputExpression(text)) return { kind: 'expression', text };
  return { kind: 'value', value: text.trim() };
}

function isSet(value: WorkflowStepInputValue | undefined): boolean {
  return value !== undefined && String(value).trim() !== '';
}

function isTrue(value: WorkflowStepInputValue | undefined): boolean {
  return value === true || String(value).trim().toLowerCase() === 'true';
}

function isExpression(value: WorkflowStepInputValue | undefined): boolean {
  return value !== undefined && isWorkflowInputExpression(String(value));
}

/**
 * A send to an existing chat that names a model: the Orchestrator refuses a
 * model override for a send a person starts, so it can't take one.
 */
function namesChatWithModel(inputs: WorkflowStepInputs): boolean {
  return isSet(inputs.chat_id) && isSet(inputs.model);
}

/** The action reads the mode in any case. */
function isSteer(value: WorkflowStepInputValue | undefined): boolean {
  return (
    String(value ?? '')
      .trim()
      .toLowerCase() === 'steer'
  );
}

function applied(inputs: WorkflowStepInputs): StartChatEdit {
  return { ok: true, inputs: { ...inputs } };
}

function refused(reason: string): StartChatEdit {
  return { ok: false, reason };
}

/**
 * `held`: inputs More inputs edits for now (an expression when Setup
 * opened). Their controls show them read-only, as for an expression, until
 * Setup opens again.
 */
export function readStartChatSetup(
  inputs: WorkflowStepInputs,
  held: ReadonlySet<string> = new Set(),
): StartChatSetupModel {
  const valueOf = (key: string): StartChatValue => {
    const value = inputs[key];
    if (held.has(key) && isSet(value))
      return { kind: 'expression', text: String(value) };
    return readValue(value);
  };
  const target: StartChatTarget = isSet(inputs.bot_id)
    ? { kind: 'bot', id: valueOf('bot_id') }
    : isSet(inputs.project_id)
      ? { kind: 'project', id: valueOf('project_id') }
      : { kind: 'unset' };
  const runIn: StartChatRunIn = isSet(inputs.chat_id)
    ? { kind: 'existing', chat: valueOf('chat_id') }
    : isExpression(inputs.new_chat)
      ? { kind: 'expression', text: String(inputs.new_chat) }
      : isTrue(inputs.new_chat)
        ? { kind: 'new' }
        : { kind: 'default', reusesEmpty: isTrue(inputs.replace_empty_chat) };
  return {
    target,
    task: valueOf('task_id'),
    runIn,
    messageSource: isSet(inputs.text_file) ? 'file' : 'inline',
    text: inputs.text === undefined ? '' : String(inputs.text),
    textFile: inputs.text_file === undefined ? '' : String(inputs.text_file),
    literal: valueOf('literal_text'),
    hasReferences: isSet(inputs.text_references),
    model: valueOf('model'),
    thinking: valueOf('thinking_effort'),
    planMode: valueOf('plan_mode'),
    approvalMode: valueOf('approval_mode'),
    usesPluginCollection: isSet(inputs.plugin_collection_id),
  };
}

export const START_CHAT_REFUSALS = {
  runInExpression:
    'Where this step posts is set by an expression. Change it in More inputs.',
  newChatNeedsChat:
    'A new chat can’t take attachments, file references or an input mode. Remove them in More inputs first.',
  chatBlank: 'Pick a chat for the step to post to.',
  referencesSet:
    'The message has references into its text, which this change would break. Remove them in More inputs first.',
  textBlank:
    'Write the message first. The step reads its file until there’s a message here.',
  fileBlank: 'Enter the file to read the message from.',
  literalFile: 'A message read from a file is always sent as written.',
  literalBlank:
    'Once its expressions fill in, this message is blank. Write a message first, or keep Send exactly as written on.',
  chatNeeded: 'Pick a chat in that task for the step to post to.',
  attachmentsMove:
    'The step attaches files from its task. Remove the attachment paths in More inputs before posting elsewhere.',
  terminalNeedsClaude:
    'The step sets an interface mode, which only Claude models take. Remove the interface mode in More inputs first.',
  orchestratorModel:
    'A manual run can’t change the model of an existing Orchestrator chat. Use the default model, or post in a new chat.',
  steerBot:
    'The Orchestrator’s chats can’t be steered. Change the mode in More inputs first.',
  settingsConflict: (setting: string): string =>
    setting === 'model'
      ? 'This chat runs in its terminal, which keeps its own model. Use the default model, or pick another chat.'
      : setting === 'plugins'
        ? 'This chat runs in its terminal, which keeps its own plugins. Remove the step’s plugins in More inputs, or pick another chat.'
        : `This chat runs in its terminal, which keeps its own ${setting}. Set the step’s ${setting} to match it, or pick another chat.`,
} as const;

/** Where the step posts, keeping its task and chat; an id replaces an expression. */
export function setStartChatTarget(
  inputs: WorkflowStepInputs,
  kind: 'project' | 'bot',
  id: string,
): StartChatEdit {
  if (kind === 'bot' && isSteer(inputs.mode))
    return refused(START_CHAT_REFUSALS.steerBot);
  if (kind === 'bot' && namesChatWithModel(inputs))
    return refused(START_CHAT_REFUSALS.orchestratorModel);
  const other = kind === 'project' ? 'bot_id' : 'project_id';
  const key = kind === 'project' ? 'project_id' : 'bot_id';
  return applied(
    setWorkflowStepInput(
      setWorkflowStepInput(inputs, other, undefined),
      key,
      id,
    ),
  );
}

/** The task the step posts in; a blank one clears it. */
export function setStartChatTask(
  inputs: WorkflowStepInputs,
  taskId: string,
): StartChatEdit {
  return applied(
    setWorkflowStepInput(
      inputs,
      'task_id',
      taskId.trim() === '' ? undefined : taskId,
    ),
  );
}

/**
 * An existing chat's saved settings. A chat that runs in its terminal takes
 * only the settings it already has, so a send whose setting differs is
 * refused when it runs, and picking such a chat is refused now. Any other
 * chat takes the step's settings for the turn.
 */
export interface StartChatChatSettings {
  readonly terminal: boolean;
  readonly approvalMode?: string;
  readonly planMode?: boolean;
  readonly thinkingEffort?: string;
}

/**
 * The settings a terminal chat would refuse, by name, compared as the host
 * compares them: a chat with no plan mode saved is out of plan mode.
 */
export function startChatSettingsConflicts(
  inputs: WorkflowStepInputs,
  chat: StartChatChatSettings,
): readonly string[] {
  if (!chat.terminal) return [];
  const literal = (key: string): string | undefined => {
    const value = inputs[key];
    if (!isSet(value) || isExpression(value)) return undefined;
    return String(value).trim();
  };
  const conflicts: string[] = [];
  const approval = literal('approval_mode');
  if (approval !== undefined && approval !== chat.approvalMode)
    conflicts.push('approval mode');
  // The host turns a named model into a model config it compares with the
  // chat's, which the panel can't reproduce: a model is refused.
  if (literal('model') !== undefined) conflicts.push('model');
  const thinking = literal('thinking_effort');
  if (thinking !== undefined && thinking !== chat.thinkingEffort)
    conflicts.push('thinking level');
  // The host merges the step's plugins into the chat's selections, which a
  // terminal chat takes only as it has them: not checkable here, so refused.
  if (
    ['plugins', 'plugin_selections', 'plugin_collection_id'].some(
      (key) => literal(key) !== undefined,
    )
  )
    conflicts.push('plugins');
  const plan = literal('plan_mode');
  if (
    plan !== undefined &&
    (plan.toLowerCase() === 'true') !== (chat.planMode ?? false)
  )
    conflicts.push('plan mode');
  return conflicts;
}

/** The first setting a terminal chat would refuse, as the reason, or null. */
export function startChatSettingsConflict(
  inputs: WorkflowStepInputs,
  chat: StartChatChatSettings,
): string | null {
  const [first] = startChatSettingsConflicts(inputs, chat);
  return first === undefined
    ? null
    : START_CHAT_REFUSALS.settingsConflict(first);
}

/**
 * Run in, as one edit of every key it couples, so the action never gets a
 * draft it refuses: New chat each run sets `new_chat` and clears `chat_id`
 * (and a `steer` mode, which needs a chat); an existing chat sets `chat_id`
 * and clears `new_chat`, `interface_mode` and `replace_empty_chat`, which
 * apply only to a new chat. An expression in any of them, inputs only a chat
 * takes (for New chat), or a chat whose settings the step's conflict with
 * (for an existing one) refuses the switch with the reason.
 */
export function setStartChatRunIn(
  inputs: WorkflowStepInputs,
  runIn:
    | { readonly kind: 'new' }
    | {
        readonly kind: 'existing';
        readonly chatId: string;
        readonly chat?: StartChatChatSettings;
      }
    | { readonly kind: 'default' },
): StartChatEdit {
  if (RUN_IN_INPUTS.some((key) => isExpression(inputs[key])))
    return refused(START_CHAT_REFUSALS.runInExpression);
  if (runIn.kind === 'new' || runIn.kind === 'default') {
    if (CHAT_ONLY_INPUTS.some((key) => isSet(inputs[key])))
      return refused(START_CHAT_REFUSALS.newChatNeedsChat);
    let next = setWorkflowStepInput(inputs, 'chat_id', undefined);
    // The default names neither: the task's empty chat, or a new one.
    next = setWorkflowStepInput(
      next,
      'new_chat',
      runIn.kind === 'new' ? 'true' : undefined,
    );
    if (isSteer(inputs.mode))
      next = setWorkflowStepInput(next, 'mode', undefined);
    return applied(next);
  }
  const chatId = runIn.chatId.trim();
  if (chatId === '') return refused(START_CHAT_REFUSALS.chatBlank);
  if (isSet(inputs.bot_id) && isSet(inputs.model))
    return refused(START_CHAT_REFUSALS.orchestratorModel);
  const conflict =
    runIn.chat === undefined
      ? null
      : startChatSettingsConflict(inputs, runIn.chat);
  if (conflict !== null) return refused(conflict);
  let next = setWorkflowStepInput(inputs, 'chat_id', chatId);
  for (const key of ['new_chat', 'interface_mode', 'replace_empty_chat'])
    next = setWorkflowStepInput(next, key, undefined);
  return applied(next);
}

/** Where the step posts, written as one edit. */
export interface StartChatPlace {
  readonly target?: { readonly kind: 'project' | 'bot'; readonly id: string };
  readonly taskId?: string;
  /** The chat in that task, with its saved settings. */
  readonly chat?: {
    readonly chatId: string;
    readonly settings: StartChatChatSettings;
  };
}

/**
 * Posts to a place, its task and, for Existing chat, a chat in that task,
 * in one edit. A chat belongs to its task, so changing the place or the task
 * of a step that names a chat is refused unless the edit names the new chat,
 * or clears the task (a blank `taskId`), which takes Run in back to the
 * default.
 */
export function setStartChatPlace(
  inputs: WorkflowStepInputs,
  place: StartChatPlace,
): StartChatEdit {
  const differs = (key: string, value: string): boolean =>
    String(inputs[key] ?? '').trim() !== value;
  const moves =
    (place.target !== undefined &&
      (differs(
        place.target.kind === 'bot' ? 'bot_id' : 'project_id',
        place.target.id,
      ) ||
        isSet(
          inputs[place.target.kind === 'bot' ? 'project_id' : 'bot_id'],
        ))) ||
    (place.taskId !== undefined && differs('task_id', place.taskId));
  // A blank task is no task, so no chat in one either: a custom Bot starts
  // its own task each run.
  const clearsTask = place.taskId !== undefined && place.taskId.trim() === '';
  const namesChat = isSet(inputs.chat_id) && !isExpression(inputs.chat_id);
  if (moves && namesChat && place.chat === undefined && !clearsTask)
    return refused(START_CHAT_REFUSALS.chatNeeded);
  // Attachment paths are read from the task's own files.
  if (moves && isSet(inputs.attachment_paths))
    return refused(START_CHAT_REFUSALS.attachmentsMove);
  let next = inputs;
  if (clearsTask && isSet(inputs.chat_id)) {
    const edit = setStartChatRunIn(next, { kind: 'default' });
    if (!edit.ok) return edit;
    next = edit.inputs;
  }
  if (place.target !== undefined) {
    const edit = setStartChatTarget(next, place.target.kind, place.target.id);
    if (!edit.ok) return edit;
    next = edit.inputs;
  }
  if (place.taskId !== undefined) {
    const edit = setStartChatTask(next, place.taskId);
    if (!edit.ok) return edit;
    next = edit.inputs;
  }
  if (place.chat !== undefined) {
    const edit = setStartChatRunIn(next, {
      kind: 'existing',
      chatId: place.chat.chatId,
      chat: place.chat.settings,
    });
    if (!edit.ok) return edit;
    next = edit.inputs;
  }
  return applied(next);
}

/**
 * Writes the message here: sets `text` (or keeps the one the step has) and
 * clears `text_file`, in one edit. Refused while references point into the
 * text, and when the message would be blank.
 */
export function writeStartChatMessageHere(
  inputs: WorkflowStepInputs,
  text?: string,
): StartChatEdit {
  if (isSet(inputs.text_references))
    return refused(START_CHAT_REFUSALS.referencesSet);
  const message =
    text ?? (inputs.text === undefined ? '' : String(inputs.text));
  if (message.trim() === '') return refused(START_CHAT_REFUSALS.textBlank);
  // Filled in, a message made only of blank expressions (`${{ null }}`) is
  // empty, and the file the step reads would be gone.
  if (
    !isTrue(inputs.literal_text) &&
    askAnAgentPromptFileResolvesBlank(message)
  )
    return refused(START_CHAT_REFUSALS.textBlank);
  const withText = setWorkflowStepInput(inputs, 'text', message);
  return applied(setWorkflowStepInput(withText, 'text_file', undefined));
}

/**
 * Reads the message from `file`: sets `text_file` and clears `text` and
 * `literal_text`, which applies only to `text`, in one edit. Refused while
 * references point into the text.
 */
export function readStartChatMessageFromFile(
  inputs: WorkflowStepInputs,
  file: string,
): StartChatEdit {
  if (isSet(inputs.text_references))
    return refused(START_CHAT_REFUSALS.referencesSet);
  // An expression that always comes out blank (`${{ null }}`) leaves the
  // step with no message.
  if (askAnAgentPromptFileResolvesBlank(file))
    return refused(START_CHAT_REFUSALS.fileBlank);
  let next = setWorkflowStepInput(inputs, 'text_file', file.trim());
  next = setWorkflowStepInput(next, 'text', undefined);
  return applied(setWorkflowStepInput(next, 'literal_text', undefined));
}

/** The model the chat runs on; `undefined` for the default. */
export function setStartChatModel(
  inputs: WorkflowStepInputs,
  model: string | undefined,
  /** Whether a model runs on Claude, as the host knows it. */
  runsOnClaude: (model: string) => boolean | undefined = () => undefined,
): StartChatEdit {
  if (
    model !== undefined &&
    isSet(inputs.interface_mode) &&
    runsOnClaude(model) === false
  )
    return refused(START_CHAT_REFUSALS.terminalNeedsClaude);
  if (model !== undefined && isSet(inputs.bot_id) && isSet(inputs.chat_id))
    return refused(START_CHAT_REFUSALS.orchestratorModel);
  return applied(setWorkflowStepInput(inputs, 'model', model));
}

/** The file a step reading its message from a file reads, replaced. */
export function setStartChatMessageFile(
  inputs: WorkflowStepInputs,
  file: string,
): StartChatEdit {
  // References are offsets into the message the file holds.
  if (isSet(inputs.text_references))
    return refused(START_CHAT_REFUSALS.referencesSet);
  if (askAnAgentPromptFileResolvesBlank(file))
    return refused(START_CHAT_REFUSALS.fileBlank);
  return applied(setWorkflowStepInput(inputs, 'text_file', file.trim()));
}

/** Send exactly as written (`literal_text`), for a message written here. */
export function setStartChatLiteral(
  inputs: WorkflowStepInputs,
  literal: boolean,
): StartChatEdit {
  if (isSet(inputs.text_file)) return refused(START_CHAT_REFUSALS.literalFile);
  // Literal or filled in, the text the references point into changes.
  if (isSet(inputs.text_references))
    return refused(START_CHAT_REFUSALS.referencesSet);
  // Filled in once the switch is off, a message made only of blank
  // expressions (`${{ null }}`) is empty.
  if (
    !literal &&
    askAnAgentPromptFileResolvesBlank(
      inputs.text === undefined ? '' : String(inputs.text),
    )
  )
    return refused(START_CHAT_REFUSALS.literalBlank);
  return applied(
    setWorkflowStepInput(inputs, 'literal_text', literal ? 'true' : undefined),
  );
}

/**
 * Inputs a control shows only as a value it can set: as an expression the
 * control shows it read-only, and More inputs edits it as written.
 */
const KEPT_WHEN_EXPRESSION: ReadonlySet<string> = new Set([
  'project_id',
  'bot_id',
  'task_id',
  'chat_id',
  'new_chat',
  'literal_text',
  'model',
  'thinking_effort',
  'plan_mode',
  'approval_mode',
]);

/**
 * The inputs the Start chat layout edits for this step. A message with
 * references into its text is edited with them, in More inputs: an edit
 * here would leave their offsets pointing at other text.
 */
export function startChatEditedInputs(
  inputs: WorkflowStepInputs,
): ReadonlySet<string> {
  const referenced = isSet(inputs.text_references);
  return new Set(
    START_CHAT_INPUTS.filter(
      (key) =>
        !(KEPT_WHEN_EXPRESSION.has(key) && isExpression(inputs[key])) &&
        !(referenced && key === 'text'),
    ),
  );
}

/** Inputs whose value makes the action start a chat rather than reuse one. */
const SEED_INPUTS = [
  'model',
  'thinking_effort',
  'speed',
  'fast_mode',
  'plan_mode',
  'approval_mode',
  'plugins',
  'plugin_selections',
  'plugin_collection_id',
  'interface_mode',
] as const;

/**
 * Whether a step that names no chat always starts one: any setting the new
 * chat is seeded with rules out the task's empty chat.
 */
export function startChatSeedsNewChat(inputs: WorkflowStepInputs): boolean {
  return SEED_INPUTS.some((key) => {
    const value = inputs[key];
    // An expression is decided when the step runs, and an empty plugin
    // list seeds nothing.
    if (!isSet(value) || isExpression(value)) return false;
    const text = String(value).trim();
    if (key === 'plugins' && text === '[]') return false;
    // A scheduled run drops the canopy interface mode.
    return !(key === 'interface_mode' && text === 'canopy');
  });
}

/** The inputs Start chat leaves to More inputs: every one it doesn't edit. */
export function startChatMoreInputs(
  inputs: WorkflowStepInputs,
): Record<string, WorkflowStepInputValue> {
  const edited = startChatEditedInputs(inputs);
  return Object.fromEntries(
    Object.entries(inputs).filter(([key]) => !edited.has(key)),
  );
}
