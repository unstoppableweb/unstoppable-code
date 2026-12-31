import {
  readAutoResumeMetadata,
  type AutoResumeMetadata,
} from '@canopy/protocol/remote-control/shell';
import { chatAgentSent } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  requireProviderForModel,
  type AgentProviderType,
  type ChatSendMessageRequest,
  type ChatWatcherFiredInfo,
} from '@canopy/desktop-shared/types';

export function buildTrustedUserPromptEvent(request: ChatSendMessageRequest): {
  type: 'canopy_user_prompt';
  original_text: string;
  canopy_turn_user_message_id: string;
  canopy_resumes_interrupted_turn?: true;
  canopy_resumes_user_message_id?: string;
  provider: AgentProviderType;
  canopy_persisted_messages: Array<{
    id: string;
    role: 'user';
    userMessageSource?: 'agent' | 'auto_resume';
    autoResume?: AutoResumeMetadata;
    agentSent?: NonNullable<ChatSendMessageRequest['agentSent']>;
    remoteInput?: true;
    timestamp: number;
    blocks: Array<
      | {
          type: 'file_references';
          references: NonNullable<ChatSendMessageRequest['fileReferences']>;
        }
      | { type: 'text'; text: string }
    >;
    attachmentPaths?: string[];
    attachmentPromptContexts?: NonNullable<
      ChatSendMessageRequest['attachmentPromptContexts']
    >;
    inputMode?: NonNullable<ChatSendMessageRequest['inputMode']>;
    watcherFired?: ChatWatcherFiredInfo;
  }>;
} {
  const autoResume = readAutoResumeMetadata(request.autoResume);
  const provider =
    request.providerType ??
    (request.model ? requireProviderForModel(request.model) : 'claude');
  return {
    type: 'canopy_user_prompt',
    original_text: request.text,
    canopy_turn_user_message_id: request.userMessageId,
    ...(request.resumesInterruptedTurn
      ? { canopy_resumes_interrupted_turn: true as const }
      : {}),
    ...(autoResume?.resumesUserMessageId
      ? { canopy_resumes_user_message_id: autoResume.resumesUserMessageId }
      : {}),
    provider,
    canopy_persisted_messages: [
      {
        id: request.userMessageId,
        role: 'user',
        // Ingestion replaces the already-persisted message with this id, so it
        // must carry the same agent-sent marking as buildPersistedUserMessage.
        // A message an external MCP agent sent stays the person's own.
        ...(autoResume
          ? { userMessageSource: 'auto_resume' as const, autoResume }
          : chatAgentSent(request.agentSent)
            ? { userMessageSource: 'agent' as const }
            : {}),
        ...(request.agentSent ? { agentSent: request.agentSent } : {}),
        ...(request.remoteInput === true ? { remoteInput: true as const } : {}),
        timestamp: Date.now(),
        blocks: [
          ...(request.fileReferences?.length
            ? [
                {
                  type: 'file_references' as const,
                  references: request.fileReferences,
                },
              ]
            : []),
          { type: 'text', text: request.text },
        ],
        ...(request.attachmentPaths?.length
          ? { attachmentPaths: request.attachmentPaths }
          : {}),
        ...(request.attachmentPromptContexts?.length
          ? { attachmentPromptContexts: request.attachmentPromptContexts }
          : {}),
        ...(autoResume && !autoResume.resendsUserMessage
          ? {}
          : { inputMode: request.inputMode ?? 'typed' }),
        ...(request.watcherFired ? { watcherFired: request.watcherFired } : {}),
      },
    ],
  };
}

/**
 * The prompt event an Orchestrator or Bot send saves before its turn is
 * accepted (`app-advisor/chat-service.ts`). As on the worktree send, a resume
 * names the interrupted turn it continues, so saving it records that turn
 * resumed by this prompt, never abandoned, and a retry of a send that failed
 * before `:accepted` keeps it under the same id (CAN-8555).
 */
export function buildAppAdvisorUserPromptEvent<Message>(
  request: Pick<
    ChatSendMessageRequest,
    'text' | 'userMessageId' | 'resumesInterruptedTurn' | 'autoResume'
  >,
  provider: AgentProviderType,
  persistedMessage: Message,
): {
  type: 'canopy_user_prompt';
  original_text: string;
  canopy_turn_user_message_id: string;
  canopy_resumes_interrupted_turn?: true;
  canopy_resumes_user_message_id?: string;
  provider: AgentProviderType;
  canopy_persisted_messages: [Message];
} {
  const resumesUserMessageId = readAutoResumeMetadata(
    request.autoResume,
  )?.resumesUserMessageId;
  return {
    type: 'canopy_user_prompt',
    original_text: request.text,
    canopy_turn_user_message_id: request.userMessageId,
    ...(request.resumesInterruptedTurn
      ? { canopy_resumes_interrupted_turn: true as const }
      : {}),
    ...(resumesUserMessageId
      ? { canopy_resumes_user_message_id: resumesUserMessageId }
      : {}),
    provider,
    canopy_persisted_messages: [persistedMessage],
  };
}

/**
 * A handed-off prompt's `:accepted` write, retried on demand (CAN-9964). A
 * landed write is never repeated, a call after a failed one writes again, and
 * a call that joins a write still running writes once more if it fails. The
 * dispatcher calls it right after the hand-off and before each provider event,
 * so it lands before the turn's output, and logs a failure: the provider has
 * the prompt, so nothing here fails the send.
 */
export function retryableAcceptance(
  write: () => Promise<void>,
): () => Promise<void> {
  let landed: Promise<void> | undefined;
  const attempt = (): Promise<void> => {
    if (!landed) {
      const running = write();
      landed = running;
      void running.catch(() => {
        if (landed === running) landed = undefined;
      });
    }
    return landed;
  };
  return () => landed?.catch(attempt) ?? attempt();
}
