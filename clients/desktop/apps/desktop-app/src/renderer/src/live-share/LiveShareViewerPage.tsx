import { type JSX, useEffect, useMemo, useState } from 'react';
import {
  LiveShareChatSummarySchema,
  LiveSharePendingApprovalSchema,
  LiveShareTranscriptChangeSchema,
  type LiveShareChatSummary,
  type LiveSharePendingApproval,
} from '@canopy/protocol/canopy-core';
import { LIVE_SHARE_HELLO_FEATURES } from '@canopy/protocol/remote-control';
import { FilesIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  Badge,
  Button,
  Inline,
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
import { LiveShareFilesPanel } from './LiveShareFilesPanel';
import {
  LIVE_SHARE_COMMENTS_SUBSCRIPTION,
  LIVE_SHARE_TRANSCRIPT_SUBSCRIPTION,
  LiveShareChatView,
} from './LiveShareChatView';
import { LiveShareFollowGrid } from './LiveShareFollowGrid';
import {
  LiveShareViewContext,
  useLiveShareView,
  type LiveShareView,
} from './live-share-view-context';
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
 * `live-share` reason so no control sends, edits, runs or approves.
 *
 * The composer is the standard one in a viewer mode (CAN-10119, D25): what a
 * viewer sends is a comment in the owner's comment store, shown to the owner
 * and every viewer, and never reaches the agent. To the viewer it is just
 * the chat: no "comment" label anywhere.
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

/** How long the page waits on the live stream before loading anyway. */
const SUBSCRIBE_GRACE_MS = 5_000;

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

/**
 * Today's view, for an owner on an earlier version that doesn't publish
 * its layout (CAN-10565): the chats as tabs, full width, and the files panel
 * beside them when the viewer opens it. Mixed versions always join.
 */
function LegacyViewerBody({
  chats,
  status,
}: {
  readonly chats: readonly LiveShareChatSummary[];
  readonly status: LiveShareView['status'];
}): JSX.Element {
  const view = useLiveShareView();
  const [chatId, setChatId] = useState<string | null>(null);
  // The files panel waits until the viewer opens it (CAN-10561), and stays
  // mounted once opened so reopening keeps the open file.
  const [filesOpen, setFilesOpen] = useState(false);
  const [filesMounted, setFilesMounted] = useState(false);
  // Keep the chat in view while it's listed; otherwise show the first (a
  // share opened before its first chat, or an archive).
  const shown =
    chatId !== null && chats.some((chat) => chat.chatId === chatId)
      ? chatId
      : (chats[0]?.chatId ?? null);
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <Surface variant="section" boundary="bottom">
          <Inline gap="item">
            {chats.length > 0 && shown !== null ? (
              <div className="min-w-0 flex-1">
                <TabBar
                  label="Chats"
                  items={chats.map((chat) => ({
                    id: chat.chatId,
                    label: chat.title || 'Chat',
                    replay: 'mask' as const,
                  }))}
                  value={shown}
                  onChange={(next): void => setChatId(next)}
                  scrollable
                />
              </div>
            ) : (
              <span className="flex-1" />
            )}
            <Button
              variant="ghost"
              size="compact"
              aria-pressed={filesOpen}
              pressedHover
              data-testid="live-share-files-toggle"
              onClick={(): void => {
                setFilesMounted(true);
                setFilesOpen((open) => !open);
              }}
            >
              <FilesIcon size="sm" aria-hidden="true" />
              Files
            </Button>
          </Inline>
        </Surface>
        {shown !== null && <LiveShareChatView key={shown} chatId={shown} />}
      </div>
      {filesMounted && (
        <Surface
          variant="section"
          boundary="left"
          className={`w-1/2 min-w-0 shrink-0 ${filesOpen ? 'flex' : 'hidden'}`}
          data-testid="live-share-files-panel"
        >
          <LiveShareFilesPanel
            grantId={view.grantId}
            live={status === 'connected'}
          />
        </Surface>
      )}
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
  // Chat pages are read once the live stream is open (or failed to open),
  // so any change the stream misses is already in the page.
  const [subscribed, setSubscribed] = useState(false);
  // Bumped to read the pages again (a subscribe that succeeded late).
  const [pageReload, setPageReload] = useState(0);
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
        subscriptionId: LIVE_SHARE_TRANSCRIPT_SUBSCRIPTION,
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
        subscriptionId: LIVE_SHARE_TRANSCRIPT_SUBSCRIPTION,
      });
    };
  }, [grantId, status]);

  // Viewers' messages, once for every chat of the view.
  useEffect(() => {
    if (status !== 'connected') return undefined;
    void window.api.liveShare
      .viewer({
        type: 'subscribe',
        grantId,
        subscriptionId: LIVE_SHARE_COMMENTS_SUBSCRIPTION,
        operation: 'core.liveShareComment.viewer.events',
        params: {},
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-viewer' });
      });
    return (): void => {
      void window.api.liveShare.viewer({
        type: 'unsubscribe',
        grantId,
        subscriptionId: LIVE_SHARE_COMMENTS_SUBSCRIPTION,
      });
    };
  }, [grantId, status]);

  // The chat list and approvals; each chat view takes its own messages.
  useEffect(
    () =>
      onLiveShareFrames(grantId, (subscriptionId, frame) => {
        if (subscriptionId !== LIVE_SHARE_TRANSCRIPT_SUBSCRIPTION) return;
        const parsed = FrameSchema.safeParse(frame);
        if (parsed.success && parsed.data.kind === 'end') {
          setUpdatesEnded(true);
          return;
        }
        if (!parsed.success || parsed.data.kind !== 'item') return;
        for (const change of parsed.data.item.changes) {
          if (change.type === 'chats.replaced') setChats(change.chats);
          else if (change.type === 'approvals.replaced')
            setApprovals(change.approvals);
        }
      }),
    [grantId],
  );

  const view = useMemo(
    (): LiveShareView => ({
      grantId,
      status,
      ownerName,
      chats,
      approvals,
      subscribed,
      pageReload,
      updatesEnded,
    }),
    [
      approvals,
      chats,
      grantId,
      ownerName,
      pageReload,
      status,
      subscribed,
      updatesEnded,
    ],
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
  const serves = connection?.serves ?? [];
  // An owner on an earlier version publishes no layout: today's view.
  const follows = serves.includes(LIVE_SHARE_HELLO_FEATURES.layout);
  return (
    <LiveShareViewContext.Provider value={view}>
      <div
        className="flex min-h-0 flex-1 flex-col"
        data-testid="live-share-viewer"
        data-follows={follows ? 'true' : 'false'}
      >
        <Surface variant="section" boundary="bottom" padding="compact">
          <Inline gap="item">
            <span
              className={`truncate text-m font-medium fg-primary ${POSTHOG_REPLAY_MASK_CLASS}`}
            >
              {connection?.title ?? row?.title ?? ''}
            </span>
            <span className="text-s fg-tertiary">·</span>
            <span
              className={`text-s fg-tertiary ${POSTHOG_REPLAY_BLOCK_CLASS}`}
            >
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
                {connection?.viewing} here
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
          {follows ? (
            <LiveShareFollowGrid serves={serves} />
          ) : (
            <LegacyViewerBody chats={chats} status={status} />
          )}
        </div>
      </div>
    </LiveShareViewContext.Provider>
  );
}
