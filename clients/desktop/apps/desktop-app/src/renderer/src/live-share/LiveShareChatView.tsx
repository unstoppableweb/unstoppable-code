import { type JSX, useEffect, useMemo, useRef, useState } from 'react';
import {
  LiveShareCommentChangeSchema,
  LiveShareCommentSchema,
  LiveShareTranscriptChangeSchema,
  LiveShareTranscriptPageResultSchema,
  type LiveShareComment,
  type LiveShareTranscriptChange,
} from '@canopy/protocol/canopy-core';
import { ChatComposer } from '@canopy/ui-app/code/ChatComposer';
import {
  ChatComposerShell,
  Chip,
  Notice,
  Stack,
} from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { LiveShareKeyedPerson } from '@canopy/protocol/live-share';
import { LiveSharePeopleContext } from '@canopy/ui-app/sharing';
import { z } from 'zod';
import { ChatMessageList } from '@/components/chat/ChatMessageList';
import type { ChatMessage } from '@/stores/chat/types';
import { RemoteImagesBlockedContext } from '@/lib/remote-image';
import { WorkspaceAccessContext } from '@/lib/workspace-access';
import {
  LiveShareCommentActionsContext,
  mergeLiveShareComments,
  type LiveShareCommentActions,
} from './live-share-comments';
import {
  applyChange,
  applyLive,
  type LiveChange,
  toViewerMessages,
} from './live-share-messages';
import {
  onLiveShareFrames,
  useLiveShareViewerStore,
} from './live-share-viewer-store';
import { useViewerLiveSharePeople } from './useViewerLiveSharePeople';
import { firstName, useViewerLiveShareRoom } from './useViewerLiveShareRoom';
import { LIVE_SHARE_HELLO_FEATURES } from '@canopy/protocol/remote-control';
import { useLiveShareView } from './live-share-view-context';

export const LIVE_SHARE_TRANSCRIPT_SUBSCRIPTION = 'transcript';
export const LIVE_SHARE_COMMENTS_SUBSCRIPTION = 'comments';

const FrameSchema = z.object({
  kind: z.literal('item'),
  item: z.object({ changes: z.array(LiveShareTranscriptChangeSchema) }),
});
const CommentListSchema = z.object({
  comments: z.array(LiveShareCommentSchema),
});
const CommentFrameSchema = z.object({
  kind: z.literal('item'),
  item: z.object({ change: LiveShareCommentChangeSchema }),
});
const CommentCreatedSchema = z.object({ comment: LiveShareCommentSchema });

const VIEWER_PLACEHOLDER = 'Message everyone';

function upsertComment(
  comments: readonly LiveShareComment[],
  next: LiveShareComment,
): LiveShareComment[] {
  return [
    ...comments.filter((comment) => comment.commentId !== next.commentId),
    next,
  ];
}

function toLiveChange(change: LiveShareTranscriptChange): LiveChange | null {
  switch (change.type) {
    case 'message.upserted': {
      const [message] = toViewerMessages([change.message]);
      return message ? { type: 'upsert', message } : null;
    }
    case 'message.removed':
      return { type: 'remove', messageId: change.messageId };
    case 'messages.replaced':
      return {
        type: 'replace',
        removedMessageIds: change.removedMessageIds,
        messages: toViewerMessages(change.messages),
      };
    default:
      return null;
  }
}

const NO_PEOPLE: readonly LiveShareKeyedPerson[] = [];

export function LiveShareChatView({
  chatId,
}: {
  readonly chatId: string;
}): JSX.Element {
  const { grantId, status, subscribed, pageReload, ownerName, approvals } =
    useLiveShareView();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const duringLoad = useRef<LiveChange[] | null>(null);
  const [olderNotLoaded, setOlderNotLoaded] = useState(false);
  const [comments, setComments] = useState<readonly LiveShareComment[]>([]);
  const shareId = useLiveShareViewerStore(
    (state) => state.rows.find((row) => row.grantId === grantId)?.shareId,
  );
  const keyedPeople = useLiveShareViewerStore(
    (state) => state.people[grantId] ?? NO_PEOPLE,
  );
  const people = useViewerLiveSharePeople(shareId, keyedPeople, comments);
  const ownerImage = useLiveShareViewerStore(
    (state) =>
      state.rows.find((row) => row.grantId === grantId)?.ownerImage ?? null,
  );
  const servesRoom = useLiveShareViewerStore(
    (state) =>
      state.connections[grantId]?.serves?.includes(
        LIVE_SHARE_HELLO_FEATURES.room,
      ) === true,
  );
  const room = useViewerLiveShareRoom({
    grantId,
    chatId,
    connected: status === 'connected',
    hostServesRoom: servesRoom,
    keyedPeople,
    ownerName,
    ownerImage,
  });
  const [replyTo, setReplyTo] = useState<string | null>(null);

  useEffect(() => {
    if (status !== 'connected' || !subscribed) return undefined;
    let cancelled = false;
    const pending: LiveChange[] = [];
    duringLoad.current = pending;
    void window.api.liveShare
      .viewer({
        type: 'call',
        grantId,
        operation: 'core.liveShareTranscript.page',
        params: { chatId },
      })
      .then((result) => {
        if (duringLoad.current === pending) duringLoad.current = null;
        if (cancelled || !result.ok) return;
        const page = LiveShareTranscriptPageResultSchema.safeParse(
          result.value,
        );
        if (!page.success) return;
        setMessages(applyLive(toViewerMessages(page.data.messages), pending));
        setOlderNotLoaded(page.data.before !== undefined);
      })
      .catch((error: unknown) => {
        if (duringLoad.current === pending) duringLoad.current = null;
        reportClientAppError(error, { source: 'live-share-viewer' });
      });
    return (): void => {
      cancelled = true;
      if (duringLoad.current === pending) duringLoad.current = null;
    };
  }, [chatId, grantId, status, subscribed, pageReload]);

  useEffect(
    () =>
      onLiveShareFrames(grantId, (subscriptionId, frame) => {
        if (subscriptionId !== LIVE_SHARE_TRANSCRIPT_SUBSCRIPTION) return;
        const parsed = FrameSchema.safeParse(frame);
        if (!parsed.success) return;
        for (const change of parsed.data.item.changes) {
          if (!('chatId' in change) || change.chatId !== chatId) continue;
          const live = toLiveChange(change);
          if (live === null) continue;
          duringLoad.current?.push(live);
          setMessages((current) => applyChange(current, live));
        }
      }),
    [chatId, grantId],
  );

  useEffect(() => {
    setComments([]);
    setReplyTo(null);
    if (status !== 'connected') return undefined;
    let cancelled = false;
    void window.api.liveShare
      .viewer({
        type: 'call',
        grantId,
        operation: 'core.liveShareComment.viewer.list',
        params: { chatId },
      })
      .then((result) => {
        if (cancelled || !result.ok) return;
        const list = CommentListSchema.safeParse(result.value);
        if (list.success)
          setComments((current) =>
            current.reduce(upsertComment, list.data.comments),
          );
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-viewer' });
      });
    return (): void => {
      cancelled = true;
    };
  }, [chatId, grantId, status]);

  useEffect(
    () =>
      onLiveShareFrames(grantId, (subscriptionId, frame) => {
        if (subscriptionId !== LIVE_SHARE_COMMENTS_SUBSCRIPTION) return;
        const parsed = CommentFrameSchema.safeParse(frame);
        if (!parsed.success) return;
        const { change } = parsed.data.item;
        if (change.type === 'comment.created') {
          if (change.comment.chatId === chatId)
            setComments((current) => upsertComment(current, change.comment));
        } else if (change.chatId === chatId) {
          setComments((current) =>
            current.filter((comment) => comment.commentId !== change.commentId),
          );
        }
      }),
    [chatId, grantId],
  );

  const pendingSend = useRef<{ key: string; commentId: string } | null>(null);

  const sendMessage = async (body: string): Promise<void> => {
    const key = JSON.stringify([grantId, chatId, replyTo, body]);
    const pending =
      pendingSend.current?.key === key
        ? pendingSend.current
        : { key, commentId: crypto.randomUUID() };
    pendingSend.current = pending;
    const result = await window.api.liveShare.viewer({
      type: 'call',
      grantId,
      operation: 'core.liveShareComment.viewer.create',
      params: {
        chatId,
        commentId: pending.commentId,
        body,
        anchorMessageId: replyTo,
      },
    });
    if (!result.ok) {
      if (result.code !== undefined) pendingSend.current = null;
      throw new Error(result.message);
    }
    pendingSend.current = null;
    const created = CommentCreatedSchema.safeParse(result.value);
    if (created.success && created.data.comment.chatId === chatId)
      setComments((current) => upsertComment(current, created.data.comment));
    setReplyTo(null);
  };

  const commentActions = useMemo(
    (): LiveShareCommentActions => ({
      reply: (messageId): void => setReplyTo(messageId),
      canRemove: (block): boolean => block.own,
      remove: (block): void => {
        if (!block.own) return;
        void window.api.liveShare
          .viewer({
            type: 'call',
            grantId,
            operation: 'core.liveShareComment.viewer.delete',
            params: { chatId, commentId: block.commentId },
          })
          .then((result) => {
            if (result.ok)
              setComments((current) =>
                current.filter(
                  (comment) => comment.commentId !== block.commentId,
                ),
              );
          })
          .catch((error: unknown) => {
            reportClientAppError(error, { source: 'live-share-viewer' });
          });
      },
      quotedAuthor: (commentId): string | null =>
        comments.find((comment) => comment.commentId === commentId)
          ?.authorName ?? null,
      owner: { name: ownerName, image: ownerImage, reading: false },
      readerName: room.readerName,
    }),
    [chatId, comments, grantId, ownerImage, ownerName, room.readerName],
  );

  const shownMessages = useMemo(
    () =>
      mergeLiveShareComments(messages, comments, {
        olderNotLoaded,
        presence: room.lines,
      }),
    [comments, messages, olderNotLoaded, room.lines],
  );
  const replyExcerpt = useMemo(() => {
    if (replyTo === null) return null;
    const message = messages.find((entry) => entry.id === replyTo);
    const text = message?.blocks.find((block) => block.type === 'text');
    const excerpt =
      text?.type === 'text' ? text.text.replace(/\s+/g, ' ').trim() : '';
    return excerpt.length > 80 ? `${excerpt.slice(0, 80)}…` : excerpt;
  }, [messages, replyTo]);
  const chatApprovals = useMemo(
    () => approvals.filter((approval) => approval.chatId === chatId),
    [approvals, chatId],
  );

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="live-share-chat"
      data-chat-id={chatId}
    >
      <RemoteImagesBlockedContext.Provider value>
        <WorkspaceAccessContext.Provider
          value={{ mode: 'read-only', reason: 'live-share' }}
        >
          <div className="flex min-h-0 flex-1 flex-col">
            <LiveShareCommentActionsContext.Provider value={commentActions}>
              <LiveSharePeopleContext.Provider value={people}>
                <ChatMessageList
                  detachedFromWorkspace
                  messages={shownMessages}
                  queuedMessages={[]}
                  chatId={chatId}
                  hideBranchActions
                  composerBelow
                  onClearQueuedMessage={(): void => undefined}
                />
              </LiveSharePeopleContext.Provider>
            </LiveShareCommentActionsContext.Provider>
            {chatApprovals.length > 0 && (
              <div className="px-4 pb-3">
                <Stack gap="item">
                  {chatApprovals.map((approval) => (
                    <Notice
                      key={approval.requestId}
                      intent="attention"
                      data-testid="live-share-approval"
                      title={`Waiting for ${ownerName} to approve`}
                    >
                      <span
                        className={`font-mono ${POSTHOG_REPLAY_BLOCK_CLASS}`}
                      >
                        {approval.toolName}
                        {approval.summary ? ` · ${approval.summary}` : ''}
                      </span>
                    </Notice>
                  ))}
                </Stack>
              </div>
            )}
          </div>
        </WorkspaceAccessContext.Provider>
      </RemoteImagesBlockedContext.Provider>
      <div
        className="relative z-30 mx-auto w-full max-w-[var(--chat-composer-shell-width)] chat-width-transition shrink-0 px-4 pt-2 pb-2"
        data-testid="live-share-composer"
      >
        <ChatComposerShell layout="full">
          <ChatComposer
            chrome="shell"
            sendTone="neutral"
            draftKey={`live-share:${grantId}:${chatId}`}
            placeholder={VIEWER_PLACEHOLDER}
            disabled={status !== 'connected'}
            restoreDraftOnReject
            sendButton="arrow"
            onSend={sendMessage}
            mentions={room.mentions}
            aboveEditor={
              replyTo !== null ? (
                <div className="flex min-w-0 px-2 pt-2">
                  <Chip
                    data-testid="live-share-replying-to"
                    onRemove={(): void => setReplyTo(null)}
                    removeLabel="Cancel reply"
                  >
                    <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
                      {replyExcerpt
                        ? `Replying to “${replyExcerpt}”`
                        : 'Replying'}
                    </span>
                  </Chip>
                </div>
              ) : undefined
            }
          />
        </ChatComposerShell>
        <p
          className="px-3 pt-2 text-xs text-pretty fg-tertiary"
          data-testid="live-share-composer-note"
        >
          {status === 'connected' ? (
            <>
              Everyone here sees your messages. Only{' '}
              <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
                {firstName(ownerName)}
              </span>{' '}
              can ask the agent.
            </>
          ) : (
            <>
              Reconnecting to{' '}
              <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
                {firstName(ownerName)}
              </span>
              {"'s computer…"}
            </>
          )}
        </p>
      </div>
    </div>
  );
}
