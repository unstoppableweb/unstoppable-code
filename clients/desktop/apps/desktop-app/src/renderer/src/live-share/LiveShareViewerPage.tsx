import { type JSX, useEffect, useMemo, useRef, useState } from 'react';
import {
  LiveShareChatSummarySchema,
  LiveSharePendingApprovalSchema,
  LiveShareTranscriptChangeSchema,
  LiveShareTranscriptPageResultSchema,
  type LiveShareChatSummary,
  type LiveSharePendingApproval,
  type LiveShareTranscriptChange,
} from '@canopy/protocol/canopy-core';
import {
  Badge,
  Button,
  Inline,
  Notice,
  Stack,
  Surface,
  TabBar,
} from '@canopy/ui-shared/components';
import {
  POSTHOG_REPLAY_BLOCK_CLASS,
  POSTHOG_REPLAY_MASK_CLASS,
} from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { z } from 'zod';
import { ChatMessageList } from '@/components/chat/ChatMessageList';
import type { ChatMessage } from '@/stores/chat/types';
import { RemoteImagesBlockedContext } from '@/lib/remote-image';
import { WorkspaceAccessContext } from '@/lib/workspace-access';
import { LiveShareFilesPanel } from './LiveShareFilesPanel';
import {
  applyChange,
  applyLive,
  type LiveChange,
  toViewerMessages,
} from './live-share-messages';
import {
  closeLiveShare,
  dismissLiveShare,
  onLiveShareFrames,
  useLiveShareViewerStore,
} from './live-share-viewer-store';

/*
 * A viewer's view of a live share (CAN-10120, D6, D16, D22): the owner's
 * chats and saved files, read-only, in the same chat list and file preview
 * the owner's frame uses, mounted under `WorkspaceAccessContext` with the
 * `live-share` reason so no control sends, edits, runs or approves. The
 * composer slot stays empty until CAN-10119 adds viewer messages.
 */

const ListSchema = z.object({
  chats: z.array(LiveShareChatSummarySchema),
  approvals: z.array(LiveSharePendingApprovalSchema),
});
const FrameSchema = z.union([
  z.object({
    kind: z.literal('item'),
    item: z.object({ changes: z.array(LiveShareTranscriptChangeSchema) }),
  }),
  z.object({ kind: z.literal('end') }),
]);

const TRANSCRIPT_SUBSCRIPTION = 'transcript';

/** How long the page waits on the live stream before loading anyway. */
const SUBSCRIBE_GRACE_MS = 5_000;

/** A message change for the selected chat, or null for any other change. */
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

function CenterState({
  title,
  detail,
  children,
}: {
  readonly title: string;
  readonly detail?: string;
  readonly children?: JSX.Element;
}): JSX.Element {
  return (
    <div
      className="flex flex-1 items-center justify-center p-8 text-center"
      data-testid="live-share-state"
    >
      <Stack gap="item" align="center">
        <p className="text-m font-medium fg-primary">{title}</p>
        {detail !== undefined && (
          <p className="text-s fg-secondary">{detail}</p>
        )}
        {children}
      </Stack>
    </div>
  );
}

export function LiveShareViewerPage({
  grantId,
}: {
  readonly grantId: string;
}): JSX.Element {
  const row = useLiveShareViewerStore((state) =>
    state.rows.find((entry) => entry.grantId === grantId),
  );
  const connection = useLiveShareViewerStore(
    (state) => state.connections[grantId],
  );
  const status = connection?.status ?? 'connecting';
  const ownerName = row?.ownerName ?? 'The owner';
  const [chats, setChats] = useState<readonly LiveShareChatSummary[]>([]);
  const [approvals, setApprovals] = useState<
    readonly LiveSharePendingApproval[]
  >([]);
  const [chatId, setChatId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Live changes that arrive while the selected chat's page loads; they are
  // newer than the page, so they are applied over it, in order.
  const duringLoad = useRef<LiveChange[] | null>(null);
  // The page is read once the live stream is open (or failed to open), so
  // any change the stream misses is already in the page.
  const [subscribed, setSubscribed] = useState(false);
  // Bumped to read the page again (a subscribe that succeeded late).
  const [pageReload, setPageReload] = useState(0);
  // The chat whose page is shown: a reload of the same chat keeps it on
  // screen until the new page arrives.
  const shownChat = useRef<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  /** The owner's computer ended the chat updates (they stay as last seen). */
  const [updatesEnded, setUpdatesEnded] = useState(false);

  useEffect(() => {
    void window.api.liveShare.viewer({ type: 'open', grantId });
    return (): void => {
      void window.api.liveShare.viewer({ type: 'close', grantId });
    };
  }, [grantId]);

  // Once connected: the chat list, then live changes for every chat.
  useEffect(() => {
    if (status !== 'connected') return undefined;
    let cancelled = false;
    void window.api.liveShare
      .viewer({
        type: 'call',
        grantId,
        operation: 'core.liveShareTranscript.chats.list',
        params: {},
      })
      .then((result) => {
        if (cancelled || !result.ok) return;
        const list = ListSchema.safeParse(result.value);
        if (!list.success) return;
        setChats(list.data.chats);
        setApprovals(list.data.approvals);
        setChatId((current) => current ?? list.data.chats[0]?.chatId ?? null);
        setLoaded(true);
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-viewer' });
      });
    setUpdatesEnded(false);
    setSubscribed(false);
    // A reply that stalls doesn't keep the chat empty: the page loads after
    // a short wait regardless.
    let graceFired = false;
    const grace = setTimeout(() => {
      graceFired = true;
      if (!cancelled) setSubscribed(true);
    }, SUBSCRIBE_GRACE_MS);
    void window.api.liveShare
      .viewer({
        type: 'subscribe',
        grantId,
        subscriptionId: TRANSCRIPT_SUBSCRIPTION,
        operation: 'core.liveShareTranscript.events',
        params: {},
      })
      .then((result) => {
        clearTimeout(grace);
        if (cancelled) return;
        // Without live changes the page still loads, marked not updating.
        if (!result.ok) setUpdatesEnded(true);
        // The page loaded before the stream opened: read it once more.
        else if (graceFired) setPageReload((count) => count + 1);
        setSubscribed(true);
      })
      .catch((error: unknown) => {
        clearTimeout(grace);
        if (!cancelled) {
          setUpdatesEnded(true);
          setSubscribed(true);
        }
        reportClientAppError(error, { source: 'live-share-viewer' });
      });
    return (): void => {
      cancelled = true;
      clearTimeout(grace);
      setSubscribed(false);
      void window.api.liveShare.viewer({
        type: 'unsubscribe',
        grantId,
        subscriptionId: TRANSCRIPT_SUBSCRIPTION,
      });
    };
  }, [grantId, status]);

  // The selected chat's latest page, with the live changes that arrived
  // while it loaded applied on top (newer upserts and removals win).
  useEffect(() => {
    if (status !== 'connected' || chatId === null || !subscribed)
      return undefined;
    let cancelled = false;
    if (shownChat.current !== chatId) setMessages([]);
    shownChat.current = chatId;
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

  // Live deltas for the selected chat; the list and approvals for all.
  useEffect(
    () =>
      onLiveShareFrames(grantId, (subscriptionId, frame) => {
        if (subscriptionId !== TRANSCRIPT_SUBSCRIPTION) return;
        const parsed = FrameSchema.safeParse(frame);
        if (parsed.success && parsed.data.kind === 'end') {
          setUpdatesEnded(true);
          return;
        }
        if (!parsed.success || parsed.data.kind !== 'item') return;
        for (const change of parsed.data.item.changes) {
          switch (change.type) {
            case 'chats.replaced':
              setChats(change.chats);
              // Keep the chat in view while it's listed; otherwise show the
              // first (a share opened before its first chat, or an archive).
              setChatId((current) =>
                current !== null &&
                change.chats.some((chat) => chat.chatId === current)
                  ? current
                  : (change.chats[0]?.chatId ?? null),
              );
              break;
            case 'approvals.replaced':
              setApprovals(change.approvals);
              break;
            case 'message.upserted':
            case 'message.removed':
            case 'messages.replaced': {
              if (change.chatId !== chatId) break;
              const live = toLiveChange(change);
              if (live === null) break;
              // Recorded while the page loads, then applied over it.
              duringLoad.current?.push(live);
              setMessages((current) => applyChange(current, live));
              break;
            }
          }
        }
      }),
    [chatId, grantId],
  );

  const chatApprovals = useMemo(
    () => approvals.filter((approval) => approval.chatId === chatId),
    [approvals, chatId],
  );

  if (status === 'removed')
    return (
      <CenterState title="You no longer have access">
        <Button
          variant="secondary"
          size="compact"
          data-testid="live-share-remove-from-sidebar"
          onClick={(): void => dismissLiveShare(grantId)}
        >
          Remove from sidebar
        </Button>
      </CenterState>
    );
  const closeButton = (
    <Button variant="secondary" size="compact" onClick={closeLiveShare}>
      Close
    </Button>
  );
  if (status === 'offline' && !loaded)
    return (
      <CenterState
        title={`${ownerName}'s computer is offline`}
        detail="You can view it when it's back online."
      >
        {closeButton}
      </CenterState>
    );
  if (status === 'connecting' && !loaded)
    return (
      <CenterState title={`Connecting to ${ownerName}'s computer…`}>
        {closeButton}
      </CenterState>
    );

  const reconnecting = status === 'reconnecting' || status === 'offline';
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="live-share-viewer"
    >
      <Surface variant="section" boundary="bottom" padding="compact">
        <Inline gap="item">
          <span
            className={`truncate text-m font-medium fg-primary ${POSTHOG_REPLAY_MASK_CLASS}`}
          >
            {connection?.title ?? row?.title ?? ''}
          </span>
          <span className="text-s fg-tertiary">·</span>
          <span className={`text-s fg-tertiary ${POSTHOG_REPLAY_BLOCK_CLASS}`}>
            {ownerName}
          </span>
          <Badge>Read-only</Badge>
          <span className="flex-1" />
          {reconnecting && (
            <Badge data-testid="live-share-reconnecting">Reconnecting…</Badge>
          )}
          {!reconnecting && updatesEnded && (
            <Badge data-testid="live-share-not-updating">Not updating</Badge>
          )}
          {(connection?.viewing ?? 0) > 0 && (
            <span
              className="text-s fg-secondary"
              data-testid="live-share-viewing-count"
            >
              {connection?.viewing} viewing
            </span>
          )}
          <Button variant="ghost" size="compact" onClick={closeLiveShare}>
            Close
          </Button>
        </Inline>
      </Surface>
      <div
        className={`flex min-h-0 flex-1 ${reconnecting ? 'opacity-60' : ''}`}
        aria-busy={reconnecting}
      >
        <div className="flex min-w-0 flex-1 flex-col">
          {chats.length > 0 && chatId !== null && (
            <Surface variant="section" boundary="bottom">
              <TabBar
                label="Chats"
                items={chats.map((chat) => ({
                  id: chat.chatId,
                  label: chat.title || 'Chat',
                  replay: 'mask' as const,
                }))}
                value={chatId}
                onChange={(next): void => setChatId(next)}
                scrollable
              />
            </Surface>
          )}
          <RemoteImagesBlockedContext.Provider value>
            <WorkspaceAccessContext.Provider
              value={{ mode: 'read-only', reason: 'live-share' }}
            >
              <div className="flex min-h-0 flex-1 flex-col">
                {chatId !== null && (
                  <ChatMessageList
                    detachedFromWorkspace
                    messages={messages}
                    queuedMessages={[]}
                    chatId={chatId}
                    hideBranchActions
                    onClearQueuedMessage={(): void => undefined}
                  />
                )}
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
        </div>
        <Surface
          variant="section"
          boundary="left"
          className="flex w-1/2 min-w-0 shrink-0"
        >
          <LiveShareFilesPanel
            grantId={grantId}
            live={status === 'connected'}
          />
        </Surface>
      </div>
    </div>
  );
}
