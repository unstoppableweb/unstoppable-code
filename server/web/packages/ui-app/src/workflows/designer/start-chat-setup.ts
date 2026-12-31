import { APPROVAL_MODES } from '@canopy/protocol/approval-policy';
import {
  askAnAgentPromptFileResolvesBlank,
  isWorkflowInputExpression,
  setWorkflowStepInput,
  type AskAnAgentEdit,
  type WorkflowStepInputs,
  type WorkflowStepInputValue,
} from './ask-an-agent-setup';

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

export const START_CHAT_DESTINATION_INPUTS: readonly string[] = [
  'project_id',
  'bot_id',
  'task_id',
  'chat_id',
];

export const START_CHAT_APPROVAL_MODES = APPROVAL_MODES;

const CHAT_ONLY_INPUTS = [
  'attachments',
  'attachment_paths',
  'attachment_prompt_contexts',
  'file_references',
  'input_mode',
] as const;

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
  | { readonly kind: 'expression'; readonly text: string };

export type StartChatTarget =
  | { readonly kind: 'unset' }
  | { readonly kind: 'project'; readonly id: StartChatValue }
  | { readonly kind: 'bot'; readonly id: StartChatValue };

export type StartChatRunIn =
  | { readonly kind: 'new' }
  | { readonly kind: 'expression'; readonly text: string }
  | { readonly kind: 'existing'; readonly chat: StartChatValue }
  | { readonly kind: 'default'; readonly reusesEmpty: boolean };

export interface StartChatSetupModel {
  readonly target: StartChatTarget;
  readonly task: StartChatValue;
  readonly runIn: StartChatRunIn;
  readonly messageSource: 'inline' | 'file';
  readonly text: string;
  readonly textFile: string;
  readonly literal: StartChatValue;
  readonly hasReferences: boolean;
  readonly model: StartChatValue;
  readonly thinking: StartChatValue;
  readonly planMode: StartChatValue;
  readonly approvalMode: StartChatValue;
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

function namesChatWithModel(inputs: WorkflowStepInputs): boolean {
  return isSet(inputs.chat_id) && isSet(inputs.model);
}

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

export interface StartChatChatSettings {
  readonly terminal: boolean;
  readonly approvalMode?: string;
  readonly planMode?: boolean;
  readonly thinkingEffort?: string;
}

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
  if (literal('model') !== undefined) conflicts.push('model');
  const thinking = literal('thinking_effort');
  if (thinking !== undefined && thinking !== chat.thinkingEffort)
    conflicts.push('thinking level');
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

export function startChatSettingsConflict(
  inputs: WorkflowStepInputs,
  chat: StartChatChatSettings,
): string | null {
  const [first] = startChatSettingsConflicts(inputs, chat);
  return first === undefined
    ? null
    : START_CHAT_REFUSALS.settingsConflict(first);
}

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

export interface StartChatPlace {
  readonly target?: { readonly kind: 'project' | 'bot'; readonly id: string };
  readonly taskId?: string;
  readonly chat?: {
    readonly chatId: string;
    readonly settings: StartChatChatSettings;
  };
}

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
  const clearsTask = place.taskId !== undefined && place.taskId.trim() === '';
  const namesChat = isSet(inputs.chat_id) && !isExpression(inputs.chat_id);
  if (moves && namesChat && place.chat === undefined && !clearsTask)
    return refused(START_CHAT_REFUSALS.chatNeeded);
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

export function writeStartChatMessageHere(
  inputs: WorkflowStepInputs,
  text?: string,
): StartChatEdit {
  if (isSet(inputs.text_references))
    return refused(START_CHAT_REFUSALS.referencesSet);
  const message =
    text ?? (inputs.text === undefined ? '' : String(inputs.text));
  if (message.trim() === '') return refused(START_CHAT_REFUSALS.textBlank);
  if (
    !isTrue(inputs.literal_text) &&
    askAnAgentPromptFileResolvesBlank(message)
  )
    return refused(START_CHAT_REFUSALS.textBlank);
  const withText = setWorkflowStepInput(inputs, 'text', message);
  return applied(setWorkflowStepInput(withText, 'text_file', undefined));
}

export function readStartChatMessageFromFile(
  inputs: WorkflowStepInputs,
  file: string,
): StartChatEdit {
  if (isSet(inputs.text_references))
    return refused(START_CHAT_REFUSALS.referencesSet);
  if (askAnAgentPromptFileResolvesBlank(file))
    return refused(START_CHAT_REFUSALS.fileBlank);
  let next = setWorkflowStepInput(inputs, 'text_file', file.trim());
  next = setWorkflowStepInput(next, 'text', undefined);
  return applied(setWorkflowStepInput(next, 'literal_text', undefined));
}

export function setStartChatModel(
  inputs: WorkflowStepInputs,
  model: string | undefined,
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

export function setStartChatMessageFile(
  inputs: WorkflowStepInputs,
  file: string,
): StartChatEdit {
  if (isSet(inputs.text_references))
    return refused(START_CHAT_REFUSALS.referencesSet);
  if (askAnAgentPromptFileResolvesBlank(file))
    return refused(START_CHAT_REFUSALS.fileBlank);
  return applied(setWorkflowStepInput(inputs, 'text_file', file.trim()));
}

export function setStartChatLiteral(
  inputs: WorkflowStepInputs,
  literal: boolean,
): StartChatEdit {
  if (isSet(inputs.text_file)) return refused(START_CHAT_REFUSALS.literalFile);
  if (isSet(inputs.text_references))
    return refused(START_CHAT_REFUSALS.referencesSet);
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

export function startChatSeedsNewChat(inputs: WorkflowStepInputs): boolean {
  return SEED_INPUTS.some((key) => {
    const value = inputs[key];
    if (!isSet(value) || isExpression(value)) return false;
    const text = String(value).trim();
    if (key === 'plugins' && text === '[]') return false;
    return !(key === 'interface_mode' && text === 'canopy');
  });
}

export function startChatMoreInputs(
  inputs: WorkflowStepInputs,
): Record<string, WorkflowStepInputValue> {
  const edited = startChatEditedInputs(inputs);
  return Object.fromEntries(
    Object.entries(inputs).filter(([key]) => !edited.has(key)),
  );
}
