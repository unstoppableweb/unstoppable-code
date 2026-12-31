import {
  LiveShareQuoteReference,
  LiveShareRoomAttachedReference,
} from '@canopy/ui-app/sharing';
import { useLiveShareCommentActions } from '@/live-share/live-share-comments';
import { autoResumeIsMarkerOnly } from '@canopy/ui-shared/components/chat';
import { useSentAttachments } from '@/hooks/useSentAttachments';
import type { FilePathMentionIndex } from '@/lib/filePathMentionIndex';
import type { InvocableMentionIndex } from '@/lib/invocableMentionIndex';
import { buildPluginMentionIndex } from '@/lib/pluginMentionIndex';
import type { AppliedOrgMemoryTurn } from '@/stores/chatStore';
import {
  UserBubble as SharedUserBubble,
  UserBubbleCancelledNote,
  SteeringTitle,
} from '@canopy/ui-shared';
import {
  AutoResumeMarker,
  readMessageAutoResume,
  SubagentReferenceAttachment,
  useChatMessageContextMenu,
  WakeTurnBoundary,
  watcherFiredPresentation,
} from '@canopy/ui-shared/components';
import {
  isInTurnSteering,
  useAgentSentReceivingContext,
  type AgentSentReceivingContext,
} from '@canopy/ui-shared';
import { AgentSentRunFrame } from '@canopy/ui-app';
import { FirstSteerNoteOr } from '@canopy/ui-app/onboarding-tips';
import { SendWhileRunningTipToggle } from '@/components/settings/SendWhileRunningSettingsRow';
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { isBotTaskResultMessageId } from '@/lib/bot-task-results';
import { ChatBlockRenderer } from './ChatBlockRenderer';
import { CollapsibleUserMessageContent } from './CollapsibleUserMessageContent';
import { MemoryUsedButton } from './MemoryUsedDialog';
import { MessageImages } from './MessageImages';
import { WorkflowMessageAttachments } from './WorkflowMessageAttachments';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isLegacyWorkflowArchiveScopeId } from '@canopy/protocol/chat-targets';
import { CloudMessageMedia } from './CloudMessageMedia';
import { hasCloudAttachments } from '@/cloud-chats/cloud-message-attachments';
import { MutedUserBubblesContext } from './muted-user-bubbles-context';
import { ResetToPointDialog } from './ResetToPointDialog';
import type { DisplayMessage } from './types';
import { WatcherFiredTitle } from './WatcherFiredTitle';
import { LegacyTranscriptSearchContext } from './transcript-search-reveal';
import { userMessagePresentation } from './user-message-presentation';

interface UserBubbleProps {
  receivingContext?: AgentSentReceivingContext;
  message: DisplayMessage;
  outputlessAutoResume?: boolean;
  onResetToPoint?: (userMessageId: string) => Promise<void>;
  invocableMentionIndex?: InvocableMentionIndex | null;
  filePathMentionIndex?: FilePathMentionIndex | null;
  originChatTabId?: string;
  appliedMemory?: AppliedOrgMemoryTurn;
  forceExpanded?: boolean;
  onJumpToMessage?: (element: HTMLElement) => void;
}

export const UserBubble = memo(function UserBubble({
  message,
  outputlessAutoResume = false,
  receivingContext: explicitContext,
  onResetToPoint,
  invocableMentionIndex,
  filePathMentionIndex,
  originChatTabId,
  appliedMemory,
  forceExpanded = false,
  onJumpToMessage,
}: UserBubbleProps): JSX.Element {
  const receivingContext = useAgentSentReceivingContext(explicitContext);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const mutedBubble = useContext(MutedUserBubblesContext);
  const legacySearch = useContext(LegacyTranscriptSearchContext);
  const cloudAttachments = hasCloudAttachments(message.attachmentPaths);
  const fileTarget = useContext(ChatMarkdownFileTargetContext);
  const readAloudChat = useMemo(
    () =>
      fileTarget && originChatTabId
        ? {
            projectId: fileTarget.projectId,
            worktreeId: fileTarget.worktreeId,
            chatId: originChatTabId,
          }
        : undefined,
    [fileTarget, originChatTabId],
  );
  const isWorkflow =
    fileTarget?.projectId === PIPELINE_EDITOR_PROJECT_ID &&
    fileTarget.worktreeId.startsWith('wf-') &&
    !isLegacyWorkflowArchiveScopeId(fileTarget.worktreeId);
  const attachments = useSentAttachments(
    cloudAttachments || isWorkflow ? undefined : message.attachmentPaths,
  );
  const hasBody = message.blocks.some(
    (block) => block.type !== 'text' || block.text.trim() !== '',
  );

  const pluginMentionIndex = useMemo(
    () =>
      buildPluginMentionIndex(
        message.blocks.flatMap((block) =>
          block.type === 'file_references' ? block.references : [],
        ),
      ),
    [message.blocks],
  );

  const agentSent = message.agentSent;
  const isTaskResult = isBotTaskResultMessageId(message.id);
  const {
    steeringRequest,
    attachedSubagentReference,
    attachedLiveShareQuote,
    copyText,
  } = useMemo(
    () => userMessagePresentation({ agentSent, blocks: message.blocks }),
    [agentSent, message.blocks],
  );
  const { targetProps: contextMenuTarget, menu: contextMenu } =
    useChatMessageContextMenu({ messageId: message.id });
  const liveShareActions = useLiveShareCommentActions();

  const handleResetClick = useCallback((): void => {
    setResetDialogOpen(true);
  }, []);

  const handleResetConfirm = useCallback(async (): Promise<void> => {
    if (!onResetToPoint) return;
    await onResetToPoint(message.id);
    setResetDialogOpen(false);
  }, [message.id, onResetToPoint]);

  const handleResetCancel = useCallback((): void => {
    setResetDialogOpen(false);
  }, []);

  const handleRevertClick = onResetToPoint ? handleResetClick : undefined;
  const isSteering = isInTurnSteering(message);
  const isAutoResume = message.userMessageSource === 'auto_resume';
  const autoResume = isAutoResume ? readMessageAutoResume(message) : undefined;
  const markerOnly = autoResumeIsMarkerOnly(autoResume, outputlessAutoResume);
  const autoResumeMarker = isAutoResume ? (
    <AutoResumeMarker
      messageId={message.id}
      autoResume={autoResume}
      outputless={outputlessAutoResume}
      providerName={autoResume?.providerName}
      timestamp={message.timestamp}
      text={copyText}
      copyText={markerOnly ? copyText : undefined}
      onJumpToMessage={onJumpToMessage}
    />
  ) : null;
  if (markerOnly) {
    return (
      <>
        <div
          {...contextMenuTarget}
          data-role="user"
          data-chat-message-id={message.id}
        >
          {autoResumeMarker}
        </div>
        {contextMenu}
      </>
    );
  }
  const statusHeader = message.watcherFired ? (
    <WatcherFiredTitle watcherFired={message.watcherFired} />
  ) : steeringRequest ? (
    steeringRequest.title
  ) : isSteering ? (
    <FirstSteerNoteOr
      messageId={message.id}
      placement="title"
      toggle={<SendWhileRunningTipToggle />}
    >
      <SteeringTitle />
    </FirstSteerNoteOr>
  ) : undefined;
  const watcher = message.agentSent ? undefined : message.watcherFired;
  const bubble = (agentSentHeader?: ReactNode): JSX.Element => (
    <SharedUserBubble
      copyText={copyText}
      onRevert={handleRevertClick}
      onNavigate={onJumpToMessage}
      contextMenu={contextMenuTarget}
      actionsOnCorner={true}
      footer={
        appliedMemory?.facts.length === 0 ? (
          <MemoryUsedButton memory={appliedMemory} />
        ) : undefined
      }
      footerGap="inline"
      variant={
        watcher
          ? 'transcript-row'
          : message.watcherFired || steeringRequest?.variant === 'info'
            ? 'info'
            : message.agentSent
              ? 'muted'
              : mutedBubble || isAutoResume
                ? 'muted'
                : 'default'
      }
      header={
        watcher ? undefined : message.agentSent ? agentSentHeader : statusHeader
      }
      media={
        cloudAttachments && message.attachmentPaths !== undefined ? (
          <CloudMessageMedia
            attachmentPaths={message.attachmentPaths}
            alone={!hasBody}
          />
        ) : isWorkflow && originChatTabId && message.attachmentPaths?.length ? (
          <WorkflowMessageAttachments
            worktreeId={fileTarget.worktreeId}
            chatId={originChatTabId}
            messageId={message.id}
            paths={message.attachmentPaths}
            alone={!hasBody}
          />
        ) : attachments.length > 0 ? (
          <MessageImages
            attachments={attachments}
            alone={!hasBody}
            chatId={originChatTabId}
            messageId={message.id}
          />
        ) : null
      }
    >
      <div data-chat-message-id={message.id}>
        {watcher ? (
          <WakeTurnBoundary
            watcher={watcher}
            followUp={
              watcherFiredPresentation(copyText, 'block', watcher)?.text
            }
            timestamp={message.timestamp}
            forceOpen={forceExpanded || legacySearch}
          />
        ) : (
          <CollapsibleUserMessageContent
            forceExpanded={forceExpanded || isTaskResult}
            measurementKey={message.id}
          >
            {message.blocks.map((block, i) => (
              <ChatBlockRenderer
                key={i}
                block={
                  block.type !== 'text'
                    ? block
                    : steeringRequest?.textBlockIndex === i
                      ? { ...block, text: steeringRequest.text }
                      : attachedSubagentReference?.firstTextBlockIndex === i
                        ? { ...block, text: attachedSubagentReference.body }
                        : attachedLiveShareQuote?.firstTextBlockIndex === i
                          ? { ...block, text: attachedLiveShareQuote.body }
                          : block
                }
                invocableMentionIndex={invocableMentionIndex}
                filePathMentionIndex={filePathMentionIndex}
                pluginMentionIndex={pluginMentionIndex}
                originChatTabId={originChatTabId}
                preserveLineBreaks
              />
            ))}
          </CollapsibleUserMessageContent>
        )}
      </div>
      {message.cancelled ? <UserBubbleCancelledNote /> : null}
    </SharedUserBubble>
  );

  return (
    <>
      {autoResumeMarker}
      {attachedSubagentReference ? (
        <SubagentReferenceAttachment title={attachedSubagentReference.title} />
      ) : null}
      {attachedLiveShareQuote ? (
        <div className="flex justify-end gap-1.5 px-1 pb-1">
          {attachedLiveShareQuote.quotedCommentId !== null && (
            <LiveShareQuoteReference
              authorName={
                liveShareActions?.quotedAuthor?.(
                  attachedLiveShareQuote.quotedCommentId,
                ) ?? null
              }
            />
          )}
          {attachedLiveShareQuote.roomCount > 0 && (
            <LiveShareRoomAttachedReference
              count={attachedLiveShareQuote.roomCount}
            />
          )}
        </div>
      ) : null}
      {agentSent ? (
        <AgentSentRunFrame
          message={message}
          agentSent={agentSent}
          receivingContext={receivingContext}
          timestamp={message.timestamp}
          steering={isSteering}
          text={copyText}
          readAloudChat={readAloudChat}
          bubble={bubble}
        />
      ) : (
        bubble()
      )}
      {contextMenu}
      {resetDialogOpen && (
        <ResetToPointDialog
          onConfirm={handleResetConfirm}
          onCancel={handleResetCancel}
        />
      )}
    </>
  );
});
