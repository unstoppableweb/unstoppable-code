import { createHash } from 'node:crypto';
import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
} from '@canopy/agent-transcript/chat-state/types';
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

export function buildUserMessage(
  command: UserPromptSource,
  timestamp: number,
): PersistedChatMessage {
  const autoResume = readAutoResumeMetadata(
    'autoResume' in command ? command.autoResume : undefined,
  );
  return {
    id: command.userMessageId,
    role: 'user',
    ...(autoResume ? { autoResume } : {}),
    userMessageSource: autoResume
      ? 'auto_resume'
      : 'agentSent' in command && chatAgentSent(command.agentSent)
        ? 'agent'
        : 'watcherFired' in command && command.watcherFired
          ? 'watcher'
          : 'initiationSource' in command && command.initiationSource === 'hook'
            ? 'hook'
            : 'human',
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
