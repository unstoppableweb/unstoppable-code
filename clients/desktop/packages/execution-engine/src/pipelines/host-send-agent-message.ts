import {
  isChatAttachmentPromptKind,
  type ChatAttachmentPromptContext,
  type ChatInterfaceMode,
  type FileReference,
} from '@canopy/agent-transcript/types';
import { isCodexSpeed, type CodexSpeed } from '@canopy/protocol/automations';
import {
  isValidatedConfiguredPromptReferences,
  validateConfiguredPromptReferences,
  type ConfiguredPromptReference,
} from '@canopy/protocol/configured-prompt-references';
import {
  normalizeShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import { WorkerPipelineChatSendRecordSchema } from '@canopy/protocol/canopy-core';
import { isThinkingLevel, THINKING_LEVELS } from '@canopy/protocol/thinking';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import { normalizePluginSelections } from '../lib/plugin-selections-normalization';
import type { ChatTabPluginSelections } from '../execution-types';
import { APPROVAL_MODES, type ApprovalMode } from '../types/approvals';
import type { PipelineChatSendRecord } from '../types/pipeline';
import {
  presentInput,
  SAFE_BOT_ID_RE,
  SAFE_ID_RE,
  type HostInputParse,
} from './host-actions';

const STEP = 'send-agent-message';

export function keepsLiteralSendText(value: unknown): boolean {
  return (
    value === true ||
    (typeof value === 'string' && value.trim().toLowerCase() === 'true')
  );
}

const LITERAL_SEND_INPUTS: ReadonlySet<string> = new Set([
  'text',
  'text_references',
]);

export function literalSendInputs(
  uses: string | undefined,
  literalText: unknown,
): ReadonlySet<string> {
  return uses === `builtin/${STEP}` && keepsLiteralSendText(literalText)
    ? LITERAL_SEND_INPUTS
    : new Set();
}

export type SendAgentMessageTarget =
  | { kind: 'project'; projectId: string; taskId: string; chatId?: string }
  | { kind: 'bot'; botId: string; taskId: string; chatId?: string };

export interface SendAgentMessageSettings {
  model?: string;
  thinkingEffort?: StandardThinkingLevel;
  fastMode?: boolean;
  speed?: CodexSpeed;
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  plugins?: ShareablePluginRef[];
  pluginSelections?: ChatTabPluginSelections;
  interfaceMode?: ChatInterfaceMode;
}

export type SendAgentMessageInputMode = 'typed' | 'voice';

export type SendAgentMessageMode = 'queue' | 'steer';

export interface SendAgentMessageInputs {
  target: SendAgentMessageTarget;
  pluginCollectionId?: string;
  text: { kind: 'inline'; text: string } | { kind: 'file'; path: string };
  mode: SendAgentMessageMode;
  settings: SendAgentMessageSettings;
  textReferences?: ConfiguredPromptReference[];
  attachments?: string[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  fileReferences?: FileReference[];
  inputMode?: SendAgentMessageInputMode;
  literalText?: true;
  replaceEmptyChat?: true;
  newChat?: true;
}

export interface ResolvedSendAgentMessageInputs extends Omit<
  SendAgentMessageInputs,
  'text' | 'attachments' | 'pluginCollectionId'
> {
  text: string;
  attachments?: string[];
}

export const SEND_AGENT_MESSAGE_TEXT_FILE_MAX_BYTES = 1024 * 1024;

export const SEND_AGENT_MESSAGE_AUTHORITY_INPUTS = [
  'approval_mode',
  'model',
  'plan_mode',
  'plugins',
  'plugin_selections',
  'plugin_collection_id',
] as const;

export const SEND_AGENT_MESSAGE_INTERFACE_MODES: readonly ChatInterfaceMode[] =
  ['canopy', 'claude-code', 'auto'];

export const SEND_AGENT_MESSAGE_STEER_UNAVAILABLE_REASONS = [
  'missing_capability',
] as const;

export type SendAgentMessageSteerUnavailableReason =
  (typeof SEND_AGENT_MESSAGE_STEER_UNAVAILABLE_REASONS)[number];

export const SEND_AGENT_MESSAGE_OUTPUTS = [
  'chat_id',
  'state',
  'project_id',
  'bot_id',
  'task_id',
  'chat_created',
  'message_id',
  'queued_message_id',
  'turn_id',
  'accepted_at',
  'steer_unavailable_reason',
] as const;

export function emptySendAgentMessageOutputs(): Record<string, string> {
  const outputs: Record<string, string> = {};
  for (const name of SEND_AGENT_MESSAGE_OUTPUTS) {
    outputs[name] = '';
  }
  outputs.chat_created = 'false';
  return outputs;
}

const CHAT_ID_MAX = 512;
const WHITESPACE_RE = /\s/;
const NON_WHITESPACE_RE = /\S/;

function failure<T>(message: string): HostInputParse<T> {
  return { ok: false, message };
}

function parseTarget(
  inputs: Record<string, string | undefined>,
): HostInputParse<SendAgentMessageTarget> {
  const projectId = presentInput(inputs, 'project_id');
  const botId = presentInput(inputs, 'bot_id');
  const taskId = presentInput(inputs, 'task_id');
  const chatId = presentInput(inputs, 'chat_id');
  if ((projectId === undefined) === (botId === undefined)) {
    return failure(`${STEP} requires exactly one of "project_id" or "bot_id"`);
  }
  if (taskId === undefined) {
    return failure(`${STEP} requires "task_id"`);
  }
  if (!SAFE_ID_RE.test(taskId)) {
    return failure(
      `${STEP} "task_id" must be lowercase alphanumeric with hyphens`,
    );
  }
  if (
    chatId !== undefined &&
    (chatId.length > CHAT_ID_MAX || WHITESPACE_RE.test(chatId))
  ) {
    return failure(
      `${STEP} "chat_id" must be at most ${CHAT_ID_MAX} characters with no spaces`,
    );
  }
  const chat = chatId !== undefined ? { chatId } : {};
  if (projectId !== undefined) {
    return SAFE_ID_RE.test(projectId)
      ? {
          ok: true,
          value: { kind: 'project', projectId, taskId, ...chat },
        }
      : failure(
          `${STEP} "project_id" must be lowercase alphanumeric with hyphens`,
        );
  }
  const bot = botId ?? '';
  return SAFE_BOT_ID_RE.test(bot)
    ? { ok: true, value: { kind: 'bot', botId: bot, taskId, ...chat } }
    : failure(
        `${STEP} "bot_id" must be lowercase alphanumeric with hyphens or underscores`,
      );
}

function parseText(
  inputs: Record<string, string | undefined>,
): HostInputParse<SendAgentMessageInputs['text']> {
  const text = inputs.text;
  const hasText = text !== undefined && text !== '';
  const file = presentInput(inputs, 'text_file');
  if (hasText === (file !== undefined)) {
    return failure(`${STEP} requires exactly one of "text" or "text_file"`);
  }
  if (file !== undefined) {
    return { ok: true, value: { kind: 'file', path: file } };
  }
  return text !== undefined && NON_WHITESPACE_RE.test(text)
    ? { ok: true, value: { kind: 'inline', text } }
    : failure(`${STEP} "text" must contain a non-space character`);
}

function parseMode(
  inputs: Record<string, string | undefined>,
): HostInputParse<SendAgentMessageMode> {
  const mode = presentInput(inputs, 'mode')?.toLowerCase();
  if (mode === undefined || mode === 'queue') {
    return { ok: true, value: 'queue' };
  }
  return mode === 'steer'
    ? { ok: true, value: 'steer' }
    : failure(`${STEP} "mode" must be "queue" or "steer"`);
}

function parseBoolean(
  inputs: Record<string, string | undefined>,
  name: string,
): HostInputParse<boolean | undefined> {
  const value = presentInput(inputs, name)?.toLowerCase();
  if (value === undefined) return { ok: true, value: undefined };
  if (value === 'true') return { ok: true, value: true };
  if (value === 'false') return { ok: true, value: false };
  return failure(`${STEP} "${name}" must be "true" or "false"`);
}

function parseJsonArray(
  inputs: Record<string, string | undefined>,
  name: string,
): HostInputParse<unknown[] | undefined> {
  const raw = presentInput(inputs, name);
  if (raw === undefined) return { ok: true, value: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return failure(`${STEP} "${name}" must be a JSON array`);
  }
  return Array.isArray(parsed)
    ? { ok: true, value: parsed }
    : failure(`${STEP} "${name}" must be a JSON array`);
}

function parsePlugins(
  inputs: Record<string, string | undefined>,
): HostInputParse<ShareablePluginRef[] | undefined> {
  const array = parseJsonArray(inputs, 'plugins');
  if (!array.ok) return array;
  if (array.value === undefined) return { ok: true, value: undefined };
  const plugins: ShareablePluginRef[] = [];
  for (const entry of array.value) {
    try {
      plugins.push(normalizeShareablePluginRef(entry));
    } catch {
      return failure(`${STEP} "plugins" holds an invalid plugin reference`);
    }
  }
  return { ok: true, value: plugins };
}

function parseAttachments(
  inputs: Record<string, string | undefined>,
): HostInputParse<string[] | undefined> {
  const array = parseJsonArray(inputs, 'attachments');
  if (!array.ok) return array;
  if (array.value === undefined) return { ok: true, value: undefined };
  const paths: string[] = [];
  for (const entry of array.value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      return failure(`${STEP} "attachments" must list non-empty paths`);
    }
    paths.push(entry);
  }
  return { ok: true, value: paths };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePluginSelections(
  inputs: Record<string, string | undefined>,
): HostInputParse<ChatTabPluginSelections | undefined> {
  const raw = presentInput(inputs, 'plugin_selections');
  if (raw === undefined) return { ok: true, value: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  return isPlainObject(parsed)
    ? { ok: true, value: normalizePluginSelections(parsed) }
    : failure(`${STEP} "plugin_selections" must be a JSON object`);
}

function parsePluginCollectionId(
  inputs: Record<string, string | undefined>,
): HostInputParse<string | undefined> {
  const id = presentInput(inputs, 'plugin_collection_id');
  if (id === undefined) return { ok: true, value: undefined };
  return presentInput(inputs, 'plugin_selections') === undefined
    ? { ok: true, value: id }
    : failure(
        `${STEP} "plugin_collection_id" and "plugin_selections" can't both be set`,
      );
}

function parseAttachmentPaths(
  inputs: Record<string, string | undefined>,
): HostInputParse<string[] | undefined> {
  const array = parseJsonArray(inputs, 'attachment_paths');
  if (!array.ok) return array;
  if (array.value === undefined) return { ok: true, value: undefined };
  const paths: string[] = [];
  for (const entry of array.value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      return failure(`${STEP} "attachment_paths" must list non-empty paths`);
    }
    paths.push(entry);
  }
  return { ok: true, value: paths };
}

function parseAttachmentPromptContexts(
  inputs: Record<string, string | undefined>,
): HostInputParse<ChatAttachmentPromptContext[] | undefined> {
  const array = parseJsonArray(inputs, 'attachment_prompt_contexts');
  if (!array.ok) return array;
  if (array.value === undefined) return { ok: true, value: undefined };
  const contexts: ChatAttachmentPromptContext[] = [];
  for (const entry of array.value) {
    const attachmentPath: unknown = isPlainObject(entry)
      ? entry.attachmentPath
      : undefined;
    const promptKind: unknown = isPlainObject(entry)
      ? entry.promptKind
      : undefined;
    if (
      typeof attachmentPath !== 'string' ||
      !isChatAttachmentPromptKind(promptKind)
    ) {
      return failure(
        `${STEP} "attachment_prompt_contexts" holds an invalid attachment context`,
      );
    }
    contexts.push({ attachmentPath, promptKind });
  }
  return { ok: true, value: contexts };
}

function parseFileReference(entry: unknown): FileReference | undefined {
  if (!isPlainObject(entry)) return undefined;
  const { displayPath, absolutePath, repoName, kind, textStart } = entry;
  if (
    typeof displayPath !== 'string' ||
    typeof absolutePath !== 'string' ||
    (repoName !== undefined && typeof repoName !== 'string') ||
    (kind !== undefined && typeof kind !== 'string') ||
    (textStart !== undefined && typeof textStart !== 'number')
  ) {
    return undefined;
  }
  return {
    displayPath,
    absolutePath,
    ...(repoName !== undefined ? { repoName } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(textStart !== undefined ? { textStart } : {}),
  };
}

function parseFileReferences(
  inputs: Record<string, string | undefined>,
): HostInputParse<FileReference[] | undefined> {
  const array = parseJsonArray(inputs, 'file_references');
  if (!array.ok) return array;
  if (array.value === undefined) return { ok: true, value: undefined };
  const references: FileReference[] = [];
  for (const entry of array.value) {
    const reference = parseFileReference(entry);
    if (!reference) {
      return failure(
        `${STEP} "file_references" holds an invalid file reference`,
      );
    }
    references.push(reference);
  }
  return { ok: true, value: references };
}

function parseInputMode(
  inputs: Record<string, string | undefined>,
): HostInputParse<SendAgentMessageInputMode | undefined> {
  const mode = presentInput(inputs, 'input_mode');
  if (mode === undefined) return { ok: true, value: undefined };
  if (mode === 'typed' || mode === 'voice') return { ok: true, value: mode };
  return failure(`${STEP} "input_mode" must be "typed" or "voice"`);
}

interface ComposerPayload {
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  fileReferences?: FileReference[];
  inputMode?: SendAgentMessageInputMode;
}

const COMPOSER_INPUTS: ReadonlyArray<readonly [keyof ComposerPayload, string]> =
  [
    ['attachmentPaths', 'attachment_paths'],
    ['attachmentPromptContexts', 'attachment_prompt_contexts'],
    ['fileReferences', 'file_references'],
    ['inputMode', 'input_mode'],
  ];

function parseComposerPayload(
  inputs: Record<string, string | undefined>,
): HostInputParse<ComposerPayload> {
  const attachmentPaths = parseAttachmentPaths(inputs);
  if (!attachmentPaths.ok) return attachmentPaths;
  const contexts = parseAttachmentPromptContexts(inputs);
  if (!contexts.ok) return contexts;
  const fileReferences = parseFileReferences(inputs);
  if (!fileReferences.ok) return fileReferences;
  const inputMode = parseInputMode(inputs);
  if (!inputMode.ok) return inputMode;
  return {
    ok: true,
    value: {
      ...(attachmentPaths.value !== undefined
        ? { attachmentPaths: attachmentPaths.value }
        : {}),
      ...(contexts.value !== undefined
        ? { attachmentPromptContexts: contexts.value }
        : {}),
      ...(fileReferences.value !== undefined
        ? { fileReferences: fileReferences.value }
        : {}),
      ...(inputMode.value !== undefined ? { inputMode: inputMode.value } : {}),
    },
  };
}

const REFERENCE_PROMPT_MAX = SEND_AGENT_MESSAGE_TEXT_FILE_MAX_BYTES;

function synthesizeReferencePrompt(references: unknown[]): string | null {
  let prompt = '';
  for (const entry of references) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return null;
    }
    const textStart: unknown = Reflect.get(entry, 'textStart');
    const displayText: unknown = Reflect.get(entry, 'displayText');
    if (
      typeof textStart !== 'number' ||
      !Number.isSafeInteger(textStart) ||
      textStart < prompt.length ||
      typeof displayText !== 'string' ||
      textStart + displayText.length > REFERENCE_PROMPT_MAX
    ) {
      return null;
    }
    prompt = prompt.padEnd(textStart, ' ') + displayText;
  }
  return prompt;
}

function referencesFailure(error: string): HostInputParse<never> {
  return failure(`${STEP} "text_references" is invalid: ${error}`);
}

function parseTextReferences(
  inputs: Record<string, string | undefined>,
  text: SendAgentMessageInputs['text'],
): HostInputParse<ConfiguredPromptReference[] | undefined> {
  const array = parseJsonArray(inputs, 'text_references');
  if (!array.ok) return array;
  if (array.value === undefined) return { ok: true, value: undefined };
  const references = array.value;
  const prompt =
    text.kind === 'inline' ? text.text : synthesizeReferencePrompt(references);
  if (
    prompt !== null &&
    isValidatedConfiguredPromptReferences(prompt, references)
  ) {
    return { ok: true, value: references };
  }
  return referencesFailure(
    validateConfiguredPromptReferences(prompt ?? '', references) ??
      'promptReferences could not be placed in order.',
  );
}

export function parseSendAgentMessageTextReferences(
  inputs: Record<string, string | undefined>,
): HostInputParse<ConfiguredPromptReference[] | undefined> {
  const text = parseText(inputs);
  return text.ok ? parseTextReferences(inputs, text.value) : text;
}

function parseSettings(
  inputs: Record<string, string | undefined>,
): HostInputParse<SendAgentMessageSettings> {
  const settings: SendAgentMessageSettings = {};
  const model = presentInput(inputs, 'model');
  if (model !== undefined) settings.model = model;

  const thinking = presentInput(inputs, 'thinking_effort');
  if (thinking !== undefined) {
    if (!isThinkingLevel(thinking)) {
      return failure(
        `${STEP} "thinking_effort" must be one of: ${THINKING_LEVELS.join(', ')}`,
      );
    }
    settings.thinkingEffort = thinking;
  }

  const fastMode = parseBoolean(inputs, 'fast_mode');
  if (!fastMode.ok) return fastMode;
  if (fastMode.value !== undefined) settings.fastMode = fastMode.value;

  const speed = presentInput(inputs, 'speed');
  if (speed !== undefined) {
    if (!isCodexSpeed(speed)) {
      return failure(`${STEP} "speed" must be standard, fast or ultrafast`);
    }
    if (settings.fastMode !== undefined) {
      return failure(`${STEP} "speed" and "fast_mode" can't both be set`);
    }
    settings.speed = speed;
  }

  const planMode = parseBoolean(inputs, 'plan_mode');
  if (!planMode.ok) return planMode;
  if (planMode.value !== undefined) settings.planMode = planMode.value;

  const approval = presentInput(inputs, 'approval_mode');
  if (approval !== undefined) {
    const approvalMode = APPROVAL_MODES.find((mode) => mode === approval);
    if (approvalMode === undefined) {
      return failure(
        `${STEP} "approval_mode" must be one of: ${APPROVAL_MODES.join(', ')}`,
      );
    }
    settings.approvalMode = approvalMode;
  }

  const plugins = parsePlugins(inputs);
  if (!plugins.ok) return plugins;
  if (plugins.value !== undefined) settings.plugins = plugins.value;

  const pluginSelections = parsePluginSelections(inputs);
  if (!pluginSelections.ok) return pluginSelections;
  if (pluginSelections.value !== undefined)
    settings.pluginSelections = pluginSelections.value;

  const interface_ = presentInput(inputs, 'interface_mode');
  if (interface_ !== undefined) {
    const interfaceMode = SEND_AGENT_MESSAGE_INTERFACE_MODES.find(
      (mode) => mode === interface_,
    );
    if (interfaceMode === undefined) {
      return failure(
        `${STEP} "interface_mode" must be one of: ${SEND_AGENT_MESSAGE_INTERFACE_MODES.join(', ')}`,
      );
    }
    settings.interfaceMode = interfaceMode;
  }
  return { ok: true, value: settings };
}

export function parseSendAgentMessageInputs(
  inputs: Record<string, string | undefined>,
): HostInputParse<SendAgentMessageInputs> {
  const target = parseTarget(inputs);
  if (!target.ok) return target;
  const text = parseText(inputs);
  if (!text.ok) return text;
  const mode = parseMode(inputs);
  if (!mode.ok) return mode;
  const hasChat = target.value.chatId !== undefined;
  if (mode.value === 'steer' && !hasChat) {
    return failure(`${STEP} "mode: steer" requires "chat_id"`);
  }
  const settings = parseSettings(inputs);
  if (!settings.ok) return settings;
  const pluginCollectionId = parsePluginCollectionId(inputs);
  if (!pluginCollectionId.ok) return pluginCollectionId;
  if (settings.value.interfaceMode !== undefined && hasChat) {
    return failure(
      `${STEP} "interface_mode" applies only to a new chat; remove "chat_id" or "interface_mode"`,
    );
  }
  const references = parseTextReferences(inputs, text.value);
  if (!references.ok) return references;
  const attachments = parseAttachments(inputs);
  if (!attachments.ok) return attachments;
  if (attachments.value !== undefined && !hasChat) {
    return failure(`${STEP} "attachments" requires "chat_id"`);
  }
  const composer = parseComposerPayload(inputs);
  if (!composer.ok) return composer;
  if (!hasChat) {
    for (const [field, name] of COMPOSER_INPUTS) {
      if (composer.value[field] !== undefined) {
        return failure(`${STEP} "${name}" requires "chat_id"`);
      }
    }
  }
  if (
    attachments.value !== undefined &&
    composer.value.attachmentPaths !== undefined
  ) {
    return failure(
      `${STEP} "attachments" and "attachment_paths" can't both be set`,
    );
  }
  const literalText = parseBoolean(inputs, 'literal_text');
  if (!literalText.ok) return literalText;
  if (literalText.value === true && text.value.kind !== 'inline') {
    return failure(`${STEP} "literal_text" applies only to "text"`);
  }
  const replaceEmptyChat = parseBoolean(inputs, 'replace_empty_chat');
  if (!replaceEmptyChat.ok) return replaceEmptyChat;
  if (replaceEmptyChat.value === true && hasChat) {
    return failure(
      `${STEP} "replace_empty_chat" applies only to a new chat; remove "chat_id" or "replace_empty_chat"`,
    );
  }
  const newChat = parseBoolean(inputs, 'new_chat');
  if (!newChat.ok) return newChat;
  if (newChat.value === true && hasChat) {
    return failure(
      `${STEP} "new_chat" applies only to a new chat; remove "chat_id" or "new_chat"`,
    );
  }
  return {
    ok: true,
    value: {
      target: target.value,
      text: text.value,
      mode: mode.value,
      settings: settings.value,
      ...(pluginCollectionId.value !== undefined
        ? { pluginCollectionId: pluginCollectionId.value }
        : {}),
      ...(references.value !== undefined
        ? { textReferences: references.value }
        : {}),
      ...(attachments.value !== undefined
        ? { attachments: attachments.value }
        : {}),
      ...composer.value,
      ...(literalText.value === true ? { literalText: true } : {}),
      ...(replaceEmptyChat.value === true ? { replaceEmptyChat: true } : {}),
      ...(newChat.value === true ? { newChat: true } : {}),
    },
  };
}

export function checkSendAgentMessageReferences(
  text: string,
  references: ConfiguredPromptReference[] | undefined,
): string | null {
  const error = validateConfiguredPromptReferences(text, references);
  return error === null
    ? null
    : `${STEP} "text_references" is invalid: ${error}`;
}

export const pipelineChatSendRecordSchema = WorkerPipelineChatSendRecordSchema;

export function parsePipelineChatSendRecord(
  value: unknown,
): PipelineChatSendRecord | undefined {
  const parsed = pipelineChatSendRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
