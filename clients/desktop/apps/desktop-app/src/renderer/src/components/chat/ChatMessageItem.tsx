import type { AgentSentReceivingContext } from '@canopy/ui-shared';
import { TranscriptSearchRevealContext } from './transcript-search-reveal';
import { memo, type ReactNode } from 'react';
import {
  BotSilentTurnNote,
  MARKDOWN_ROOT_PROPS,
  useChatMessageContextMenu,
  WakeTurnBoundary,
} from '@canopy/ui-shared/components';
import { TRANSCRIPT_ROW_CARD_BLEED_CLASS } from '@canopy/ui-shared/components/chat';
import { isBotSilencePrefix } from '@canopy/agent-transcript/lib/bot-silence';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { readBotModeChangeMarker } from '@canopy/desktop-shared/lib/bot-mode-change';
import { BotModeChangedLine } from '@canopy/ui-app/bots';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type { AppliedOrgMemoryTurn, PendingQuestion } from '@/stores/chatStore';
import { ChatBlockRenderer, ChatVisualResult } from './ChatBlockRenderer';
import { getDisplayBlockKey } from './display-block-keys';
import { rendersNothing, rowRendersNothing } from './work-card-stack';
import { LAYOUT_BLOCK_TYPES } from '@canopy/desktop-shared/lib/transcript-fingerprint';
import { UserBubble } from './UserBubble';
import type { DisplayMessage } from './types';

export interface SpawningCallTarget {
  toolUseId?: string;
  userMessageId?: string;
}
import type { InvocableMentionIndex } from '@/lib/invocableMentionIndex';
import type { FilePathMentionIndex } from '@/lib/filePathMentionIndex';

export const ChatMessageItem = memo(function ChatMessageItem({
  message,
  outputlessAutoResume,
  receivingContext,
  turnExpanded = false,
  streaming = false,
  settled = !streaming,
  turnSettled = false,
  chatPendingQuestions,
  onResetToPoint,
  invocableMentionIndex,
  filePathMentionIndex,
  originChatTabId,
  isCodeReviewChat,
  appliedMemory,
  forceSearchExpanded = false,
  forceExpandedUserMessage = false,
  visualOnly = false,
  onJumpToMessage,
  onShowSpawningCall,
  blockKeyOffset = 0,
}: {
  message: DisplayMessage;
  outputlessAutoResume?: boolean;
  receivingContext?: AgentSentReceivingContext;
  turnExpanded?: boolean;
  streaming?: boolean;
  settled?: boolean;
  turnSettled?: boolean;
  chatPendingQuestions: PendingQuestion[];
  onResetToPoint?: (userMessageId: string) => Promise<void>;
  invocableMentionIndex?: InvocableMentionIndex | null;
  filePathMentionIndex?: FilePathMentionIndex | null;
  originChatTabId?: string;
  isCodeReviewChat?: boolean;
  appliedMemory?: AppliedOrgMemoryTurn;
  forceSearchExpanded?: boolean;
  forceExpandedUserMessage?: boolean;
  visualOnly?: boolean;
  onJumpToMessage?: (element: HTMLElement) => void;
  onShowSpawningCall?: (target: SpawningCallTarget) => void;
  blockKeyOffset?: number;
}): ReactNode {
  const { targetProps: contextMenuTarget, menu: contextMenu } =
    useChatMessageContextMenu({
      messageId: message.id,
      focusable: message.blocks.some(
        (block) => block.type === 'text' && block.text !== '',
      ),
    });
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const wake = message.blocks[0];
  if (
    message.role === 'system' &&
    message.blocks.length > 0 &&
    message.blocks.every(
      (block) =>
        block.type === 'text' && block.botDecisionOverride !== undefined,
    )
  )
    return null;
  const modeChange =
    message.role === 'system' &&
    message.blocks.length === 1 &&
    wake?.type === 'text'
      ? readBotModeChangeMarker(wake.botModeChange)
      : null;
  if (modeChange !== null)
    return (
      <div className="py-2">
        <BotModeChangedLine mode={modeChange.mode} />
      </div>
    );
  if (message.role === 'system' && wake?.type === 'wake_boundary') {
    const target: SpawningCallTarget = {
      toolUseId: wake.spawningToolUseId,
      userMessageId: wake.spawningUserMessageId,
    };
    return (
      <WakeTurnBoundary
        taskLabel={wake.taskLabel}
        event={wake.taskEvent === true}
        scheduled={wake.scheduled === true}
        toolsLoaded={wake.toolsLoaded === true}
        peerMessage={wake.peerMessage === true}
        timestamp={message.timestamp}
        onShowSpawningTurn={
          (target.toolUseId !== undefined ||
            target.userMessageId !== undefined) &&
          onShowSpawningCall
            ? (): void => onShowSpawningCall(target)
            : undefined
        }
      />
    );
  }
  if (visualOnly) {
    return (
      <div
        className="px-3"
        data-role={message.role}
        data-chat-message-id={message.id}
      >
        {message.blocks.map((block, index) =>
          block.type === 'tool_use' ? (
            <ChatVisualResult
              key={getDisplayBlockKey(block, index + blockKeyOffset)}
              result={block.result}
              variant="visual-only"
            />
          ) : block.type === 'approval_safety_denied_info' ? (
            <ChatBlockRenderer
              key={getDisplayBlockKey(block, index + blockKeyOffset)}
              block={block}
              chatPendingQuestions={chatPendingQuestions}
              originChatTabId={originChatTabId}
              originMessageId={message.id}
            />
          ) : null,
        )}
      </div>
    );
  }
  const isSystemSingleBlock =
    message.role === 'system' &&
    message.blocks.length === 1 &&
    LAYOUT_BLOCK_TYPES.has(message.blocks[0].type);

  if (isSystemSingleBlock) {
    return message.blocks.map((block, i) => (
      <ChatBlockRenderer
        key={getDisplayBlockKey(block, i)}
        block={block}
        chatPendingQuestions={chatPendingQuestions}
        invocableMentionIndex={null}
        filePathMentionIndex={null}
        originChatTabId={originChatTabId}
        originMessageId={message.id}
        isSystemMessage
      />
    ));
  }

  if (
    message.role === 'user' &&
    !message.blocks.some(
      (block) => block.type === 'text' && block.asyncQuestionAnswer,
    )
  ) {
    return (
      <UserBubble
        message={message}
        outputlessAutoResume={outputlessAutoResume}
        receivingContext={receivingContext}
        appliedMemory={appliedMemory}
        onResetToPoint={onResetToPoint}
        invocableMentionIndex={invocableMentionIndex}
        filePathMentionIndex={filePathMentionIndex}
        originChatTabId={originChatTabId}
        forceExpanded={forceExpandedUserMessage || forceSearchExpanded}
        onJumpToMessage={onJumpToMessage}
      />
    );
  }

  if (
    message.blocks.length > 0 &&
    message.blocks.every(
      (block) =>
        block.type === 'text' &&
        block.asyncQuestion &&
        chatPendingQuestions.some(
          (question) =>
            question.requestId === block.asyncQuestion?.requestId &&
            question.dismissedAt === undefined,
        ),
    )
  ) {
    return message.blocks.map((block, index) => (
      <ChatBlockRenderer
        key={getDisplayBlockKey(block, index)}
        block={block}
        chatPendingQuestions={chatPendingQuestions}
        originChatTabId={originChatTabId}
        originMessageId={message.id}
      />
    ));
  }

  if (message.role === 'assistant' && message.silent === true) {
    return <BotSilentTurnNote input={message.silentInput ?? 'background'} />;
  }
  if (
    botsEnabled &&
    streaming &&
    message.role === 'assistant' &&
    message.blocks.every((block) => block.type === 'text') &&
    isBotSilencePrefix(
      message.blocks
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join(''),
    )
  ) {
    return null;
  }

  if (rowRendersNothing(message.blocks)) {
    return null;
  }

  return (
    <TranscriptSearchRevealContext.Provider value={forceSearchExpanded}>
      <div
        className={`focus-ring flex min-w-0 max-w-full justify-start gap-2 px-3 ${TRANSCRIPT_ROW_CARD_BLEED_CLASS}`}
        data-role={message.role}
        data-chat-message-id={message.id}
        {...MARKDOWN_ROOT_PROPS}
        {...contextMenuTarget}
      >
        <div className="flex flex-col min-w-0 max-w-full text-s fg-primary has-[[data-testid=ask-user-question-card]]:w-full has-[[data-testid=live-share-message]]:w-full has-[[data-testid=chat-visual-block]]:w-full has-[[data-chat-notice]]:w-full has-[[data-step-row]]:w-full has-[[data-transcript-card]]:w-full gap-1">
          {message.blocks.map((block, i) =>
            rendersNothing(block) ? null : (
              <ChatBlockRenderer
                key={getDisplayBlockKey(block, i + blockKeyOffset)}
                block={block}
                streaming={streaming}
                settled={settled || i < message.blocks.length - 1}
                turnSettled={turnSettled}
                chatPendingQuestions={chatPendingQuestions}
                invocableMentionIndex={
                  message.role === 'assistant' ? invocableMentionIndex : null
                }
                filePathMentionIndex={
                  message.role === 'assistant' ? filePathMentionIndex : null
                }
                originChatTabId={originChatTabId}
                originMessageId={message.id}
                isCodeReviewChat={isCodeReviewChat}
                stripAgentCitations={message.role === 'assistant'}
                isSystemMessage={message.role === 'system'}
                isAssistantMessage={message.role === 'assistant'}
                progressiveMarkdown={
                  message.role === 'assistant' &&
                  turnExpanded &&
                  !forceSearchExpanded
                }
              />
            ),
          )}
        </div>
      </div>
      {contextMenu}
    </TranscriptSearchRevealContext.Provider>
  );
});
