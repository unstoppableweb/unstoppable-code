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
  TranscriptEventRow,
  useChatMessageContextMenu,
  WakeTurnBoundary,
  watcherFiredPresentation,
  AgentSentStampLine,
  useIsPhone,
} from '@canopy/ui-shared/components';
import {
  AgentSentFromLine,
  agentSentReadAloudEligible,
  isInTurnSteering,
  useAgentSentContinuation,
  useAgentSentContinued,
  useAgentSentRun,
  useAgentSentReceivingContext,
  type AgentSentReceivingContext,
} from '@canopy/ui-shared';
import { TurnReadAloudAction } from '@canopy/ui-app/voice';
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
  type JSX,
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
import { SparkleIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { WatcherFiredTitle } from './WatcherFiredTitle';
import { LegacyTranscriptSearchContext } from './transcript-search-reveal';
import {
  agentSentReadKey,
  userMessagePresentation,
} from './user-message-presentation';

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
  const agentSentContinuation = useAgentSentContinuation(message.id);
  const agentSentContinued = useAgentSentContinued(message.id);
  const agentSentRun = useAgentSentRun(message.id);
  const isPhone = useIsPhone();
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const mutedBubble = useContext(MutedUserBubblesContext);
  const legacySearch = useContext(LegacyTranscriptSearchContext);
  // Everything sent with the message is a tile inside the bubble. A cloud
  // chat's attachments are the shared message media's (CAN-6775).
  const cloudAttachments = hasCloudAttachments(message.attachmentPaths);
  const fileTarget = useContext(ChatMarkdownFileTargetContext);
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
  const { steeringRequest, attachedSubagentReference, copyText } = useMemo(
    () => userMessagePresentation({ agentSent, blocks: message.blocks }),
    [agentSent, message.blocks],
  );
  // Agent-sent text is always read as parts, so its size limit applies to a
  // lone message too; a run reads each message's own text, each sanitized
  // and parsed on its own when playback starts.
  const readAloudText = useMemo(
    () => agentSentRun?.texts ?? [copyText],
    [agentSentRun, copyText],
  );
  const readAloudMemberKeys = useMemo(
    () => agentSentRun?.messageIds.map(agentSentReadKey),
    [agentSentRun],
  );
  // The message menu (CAN-4277) copies a selection inside the bubble; the
  // corner Copy badge copies `copyText`.
  const { targetProps: contextMenuTarget, menu: contextMenu } =
    useChatMessageContextMenu({ messageId: message.id });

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
    <SteeringTitle />
  ) : undefined;
  const watcher = message.agentSent ? undefined : message.watcherFired;
  const bubble = (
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
        // An agent-sent message has no text-derived presentation; its
        // sender shows on the line above, so the bubble's title row only
        // carries the steering state.
        watcher ? undefined : message.agentSent ? (
          isSteering ? (
            <SteeringTitle />
          ) : undefined
        ) : (
          statusHeader
        )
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
      {appliedMemory && appliedMemory.facts.length > 0 ? (
        <TranscriptEventRow
          icon={<SparkleIcon size="sm" aria-hidden="true" />}
          label={`Used ${appliedMemory.facts.length} ${appliedMemory.facts.length === 1 ? 'memory' : 'memories'}`}
        >
          <div className="flex flex-col gap-2">
            <ul
              className={`flex list-none flex-col gap-1 ${REPLAY_BLOCK_CLASS}`}
            >
              {appliedMemory.facts.map((fact, index) => (
                <li
                  key={`${fact.factId ?? 'memory'}-${index}`}
                  className="whitespace-pre-wrap wrap-anywhere"
                >
                  {fact.factText}
                </li>
              ))}
            </ul>
            <MemoryUsedButton memory={appliedMemory} />
          </div>
        </TranscriptEventRow>
      ) : null}
      {agentSent ? (
        // Back-to-back messages from one sender form a run (built from the
        // rows drawn now, after every fold): the "Message from" line sits
        // above its first message and one footer, Read aloud and the time,
        // under its last. A message alone is a run of one. The rows share
        // one box so they move as one object: on the phone tier the box
        // right-aligns them together with the bubble's own fit-content
        // wrapper. Its 8px gap is the turn column's, which the footer
        // already relies on.
        <div
          data-testid="agent-sent-message"
          className={`flex min-w-0 flex-col gap-2${isPhone ? ' items-end' : ''}`}
        >
          {agentSentContinuation ? null : (
            <AgentSentFromLine
              agentSent={agentSent}
              receivingContext={receivingContext}
            />
          )}
          {bubble}
          {agentSentContinued ? null : (
            <AgentSentStampLine
              timestamp={message.timestamp}
              actions={
                // Playback keeps the key of the message whose footer started
                // it; a later footer of a run that holds that message shows
                // and stops it. A watcher message keeps its old look.
                agentSentReadAloudEligible(message) ? (
                  <TurnReadAloudAction
                    readKey={agentSentReadKey(message.id)}
                    memberKeys={readAloudMemberKeys}
                    text={readAloudText}
                  />
                ) : undefined
              }
            />
          )}
        </div>
      ) : (
        bubble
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
