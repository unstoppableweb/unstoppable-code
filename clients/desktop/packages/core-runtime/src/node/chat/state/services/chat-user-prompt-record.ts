import { createHash } from 'node:crypto';
import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
} from '@canopy/agent-transcript/chat-state/types';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import { chatAgentSent } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';

/** The sha256 of a text, as a stored body reference records it. */
export function textDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The request fields a stored user prompt is built from. */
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

/**
 * The Bot mode origins an input carried (CAN-10162 C2a), kept on its message
 * for an input without an input-delivery row: an agent's request's set, the
 * set main gives an automation run's native send, and the set of the turn
 * that armed a watcher delivery or a fork's first message (C3). A garbled set is kept
 * as the floor marker, never dropped.
 */
function agentBotModeOrigins(
  command: UserPromptSource,
): Pick<PersistedChatMessage, 'botModeOrigins'> {
  const provenance: unknown =
    'agentSent' in command &&
    chatAgentSent(command.agentSent) &&
    'agentSenderProvenance' in command
      ? command.agentSenderProvenance
      : undefined;
  const botModeOrigins = unionStoredBotModeOrigins(
    typeof provenance === 'object' && provenance !== null
      ? Reflect.get(provenance, 'botModeOrigins')
      : undefined,
    'botModeOrigins' in command ? command.botModeOrigins : undefined,
  );
  return botModeOrigins === undefined ? {} : { botModeOrigins };
}

/**
 * The one persisted record of a user prompt: every writer (a send, a queue
 * edit, a Bot dispatch) stores the same record for the same request, so a
 * same-id replay can be compared with what the chat shows (CAN-8459).
 */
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
    // A message an external MCP agent sent stays the person's own.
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
