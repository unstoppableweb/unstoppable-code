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
  /**
   * Worktree-only revert handler. When provided, the bubble renders a
   * "Revert" hover action that opens the confirmation dialog.
   */
  onResetToPoint?: (userMessageId: string) => Promise<void>;
  invocableMentionIndex?: InvocableMentionIndex | null;
  filePathMentionIndex?: FilePathMentionIndex | null;
  originChatTabId?: string;
  appliedMemory?: AppliedOrgMemoryTurn;
  forceExpanded?: boolean;
  /**
   * Jump-to-this-message handler supplied by the transcript. Clicking the
   * bubble body (not its toggles/links) scrolls the message to the top of the
   * panel; the bubble advertises it with a pointer cursor.
   */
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
  // Everything sent with the message is a tile inside the bubble. A cloud
  // chat's attachments are the shared message media's (CAN-6775).
  const cloudAttachments = hasCloudAttachments(message.attachmentPaths);
  const fileTarget = useContext(ChatMarkdownFileTargetContext);
  // The chat a paid read aloud voice bills; without one it bills personal.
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
  // A legacy workflow archive's attachments stay on MessageImages, which
  // downloads them through the archived message reference.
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
  // Early access: Copy and Revert sit on the bubble's corner at every width,
  // so a narrow bubble (the App Advisor panel) reserves no room for them.

  // Whole-plugin `@` mentions render as chips only where this message's own
  // pills say so — never by scanning prose against the plugin catalog.
  const pluginMentionIndex = useMemo(
    () =>
      buildPluginMentionIndex(
        message.blocks.flatMap((block) =>
          block.type === 'file_references' ? block.references : [],
        ),
      ),
    [message.blocks],
  );

  // A delegate's steering request arrives as a hidden instruction block; show
  // the request and its sender instead. An outside agent controls its message
  // text, so text-derived presentation never applies to it: its trusted
  // sender marker always shows.
  const agentSent = message.agentSent;
  // A Bot-started task's result posted into this Bot chat (CAN-8875) reads
  // in full, like a reply.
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
  // The message menu (CAN-4277) copies a selection inside the bubble; the
  // corner Copy badge copies `copyText`.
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
  // Only an input the provider consumed inside a running turn is steering. A
  // steer picked up after its turn settled starts a brand new turn, so it is
  // an ordinary prompt and anchors its own turn group.
  const isSteering = isInTurnSteering(message);
  // An app-sent resume prompt is never a human bubble. Its provenance is the
  // persisted source and metadata, never the prompt's text.
  const isAutoResume = message.userMessageSource === 'auto_resume';
  const autoResume = isAutoResume ? readMessageAutoResume(message) : undefined;
  const markerOnly = autoResumeIsMarkerOnly(autoResume, outputlessAutoResume);
  const autoResumeMarker = isAutoResume ? (
    <AutoResumeMarker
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
    // The first steered message wears the first-steer note (CAN-10306).
    <FirstSteerNoteOr
      messageId={message.id}
      placement="title"
      toggle={<SendWhileRunningTipToggle />}
    >
      <SteeringTitle />
    </FirstSteerNoteOr>
  ) : undefined;
  const watcher = message.agentSent ? undefined : message.watcherFired;
  // An agent-sent message's title row is its run's (`AgentSentRunFrame`).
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
        // Plain messages keep an undefined header so the bubble can skip.
        // An agent-sent message has no text-derived presentation; its run
        // decides its title row.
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
