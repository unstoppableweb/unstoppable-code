import { createHash } from 'node:crypto';
import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
} from '@canopy/agent-transcript/chat-state/types';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import { USAGE_LIMIT_RESUME_CONTINUE_PROMPT } from '@canopy/agent-transcript/lib/usage-limit-resume-prompt';
import { FAILED_TURN_RETRY_PREFIX } from '@canopy/protocol/remote-control';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import { chatAgentSent } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { isUnrecordedSender } from './chat-input-bot-origins';

export function textDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function shouldCancelSplitRefusedPrompt(
  messages: readonly PersistedChatMessage[],
  messageId: string,
): boolean {
  const prompt = messages.find(
    (message) => message.id === messageId && message.role === 'user',
  );
  if (!prompt) return false;
  if (prompt.userMessageSource !== 'hook') return true;
  const first = messages[0];
  const banner = first?.role === 'system' ? first.blocks[0]?.type : undefined;
  return (
    banner === 'builtin_gh_chat_info' || banner === 'rebase_resolution_info'
  );
}

export type UserPromptSource = Pick<
  ChatSendMessageRequest,
  'userMessageId' | 'text'
> &
  Partial<
    Pick<
      ChatSendMessageRequest,
      | 'autoResume'
      | 'agentSent'
      | 'agentSenderProvenance'
      | 'botModeOrigins'
      | 'botModeOriginsUnrecorded'
      | 'remoteInput'
      | 'fileReferences'
      | 'attachmentPaths'
      | 'attachmentPromptContexts'
      | 'inputMode'
      | 'initiationSource'
      | 'watcherFired'
      | 'contextProjectId'
      | 'writtenByPerson'
    >
  >;

type RowBotRecord = Pick<
  PersistedChatMessage,
  'botModeOrigins' | 'botModeOriginsUnrecorded'
>;

export function rowBotRecord(
  {
    agentSenderProvenance: provenance,
    botModeOriginsUnrecorded,
  }: {
    readonly agentSenderProvenance?: unknown;
    readonly botModeOriginsUnrecorded?: true;
  },
  ...stored: readonly unknown[]
): RowBotRecord {
  const botModeOrigins = unionStoredBotModeOrigins(
    typeof provenance === 'object' && provenance !== null
      ? Reflect.get(provenance, 'botModeOrigins')
      : undefined,
    ...stored,
  );
  if (botModeOriginsUnrecorded && !botModeOrigins?.length)
    return { botModeOriginsUnrecorded };
  if (botModeOrigins !== undefined) return { botModeOrigins };
  return isUnrecordedSender(provenance)
    ? { botModeOriginsUnrecorded: true }
    : {};
}

export function mergedBotRecord(
  existing: RowBotRecord,
  candidate: RowBotRecord,
): RowBotRecord {
  const { botModeOrigins } = candidate;
  if (
    existing.botModeOriginsUnrecorded &&
    (botModeOrigins === undefined || botModeOrigins.length === 0)
  )
    return { botModeOriginsUnrecorded: true };
  const union = unionStoredBotModeOrigins(
    existing.botModeOrigins,
    botModeOrigins,
  );
  if (union !== undefined) return { botModeOrigins: union };
  return candidate.botModeOriginsUnrecorded
    ? { botModeOriginsUnrecorded: true }
    : {};
}

function agentBotModeOrigins(command: UserPromptSource): RowBotRecord {
  const provenance: unknown =
    'agentSent' in command &&
    chatAgentSent(command.agentSent) &&
    'agentSenderProvenance' in command
      ? command.agentSenderProvenance
      : undefined;
  return rowBotRecord(
    {
      agentSenderProvenance: provenance,
      botModeOriginsUnrecorded: command.botModeOriginsUnrecorded,
    },
    'botModeOrigins' in command ? command.botModeOrigins : undefined,
  );
}

const messageText = (message: PersistedChatMessage): string =>
  message.blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();

const holdsOnlyToolResults = (message: PersistedChatMessage): boolean =>
  message.blocks.length > 0 &&
  message.blocks.every((block) => block.type === 'tool_result');

function lastTurnWrittenByPerson(
  messages: readonly PersistedChatMessage[],
  text: string,
  delegateSent: (messageId: string) => boolean,
): boolean {
  const inputs = messages.filter(
    (message) =>
      message.role === 'user' &&
      !message.parentBlockId &&
      !message.parentToolUseId &&
      !holdsOnlyToolResults(message),
  );
  const said = inputs[inputs.map(messageText).lastIndexOf(text)];
  if (
    said &&
    text !== USAGE_LIMIT_RESUME_CONTINUE_PROMPT &&
    said.userMessageSource !== 'auto_resume' &&
    said.writtenByPerson !== true
  )
    return false;
  const seen = new Set<string>();
  let last = inputs.length - 1;
  for (;;) {
    const start = inputs
      .slice(0, last + 1)
      .map(isRootUserTurnBoundary)
      .lastIndexOf(true);
    const root = inputs[start];
    if (!root || root.hidden || seen.has(root.id)) return false;
    seen.add(root.id);
    const resumes = root.userMessageSource === 'auto_resume';
    if (
      !inputs
        .slice(resumes ? start + 1 : start, last + 1)
        .every(
          (message) =>
            message.writtenByPerson === true ||
            (message.id !== root.id && delegateSent(message.id)),
        )
    )
      return false;
    if (!resumes) return true;
    const resumed = readAutoResumeMetadata(
      root.autoResume,
    )?.resumesUserMessageId;
    last = inputs.findIndex((message) => message.id === resumed);
    if (last < 0) return false;
  }
}

export function sentAsWrittenByPerson(
  messages: readonly PersistedChatMessage[],
  send: UserPromptSource,
  delegateSent: (messageId: string) => boolean = () => false,
): boolean {
  const { initiationSource } = send;
  if (
    send.autoResume !== undefined ||
    send.agentSent !== undefined ||
    send.agentSenderProvenance !== undefined ||
    send.watcherFired !== undefined ||
    (initiationSource !== undefined &&
      initiationSource !== 'user' &&
      initiationSource !== 'portal')
  )
    return false;
  return send.userMessageId.startsWith(`${FAILED_TURN_RETRY_PREFIX}-`)
    ? lastTurnWrittenByPerson(messages, send.text.trim(), delegateSent)
    : send.writtenByPerson === true || send.remoteInput === true;
}

export function buildUserMessage(
  command: UserPromptSource,
  timestamp: number,
): PersistedChatMessage {
  const autoResume = readAutoResumeMetadata(
    'autoResume' in command ? command.autoResume : undefined,
  );
  const userMessageSource = autoResume
    ? 'auto_resume'
    : 'agentSent' in command && chatAgentSent(command.agentSent)
      ? 'agent'
      : 'watcherFired' in command && command.watcherFired
        ? 'watcher'
        : 'initiationSource' in command && command.initiationSource === 'hook'
          ? 'hook'
          : 'human';
  return {
    id: command.userMessageId,
    role: 'user',
    ...(autoResume ? { autoResume } : {}),
    userMessageSource,
    ...(command.writtenByPerson === true && userMessageSource === 'human'
      ? { writtenByPerson: true }
      : {}),
    ...('agentSent' in command && command.agentSent
      ? { agentSent: command.agentSent }
      : {}),
    ...agentBotModeOrigins(command),
    ...('remoteInput' in command && command.remoteInput === true
      ? { remoteInput: true }
      : {}),
    timestamp,
    blocks: [
      ...(command.fileReferences?.length
        ? [
            {
              type: 'file_references' as const,
              references: command.fileReferences,
            },
          ]
        : []),
      { type: 'text' as const, text: command.text },
    ],
    ...(command.attachmentPaths?.length
      ? { attachmentPaths: command.attachmentPaths }
      : {}),
    ...(command.attachmentPromptContexts?.length
      ? { attachmentPromptContexts: command.attachmentPromptContexts }
      : {}),
    ...(command.inputMode && !(autoResume && !autoResume.resendsUserMessage)
      ? { inputMode: command.inputMode }
      : {}),
    ...('watcherFired' in command && command.watcherFired
      ? { watcherFired: command.watcherFired }
      : {}),
    ...('contextProjectId' in command && command.contextProjectId !== undefined
      ? { contextProjectId: command.contextProjectId }
      : {}),
  };
}
