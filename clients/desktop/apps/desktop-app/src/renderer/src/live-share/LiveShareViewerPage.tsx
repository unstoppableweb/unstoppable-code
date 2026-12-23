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
  Button,
  EmptyState,
  Inline,
  PresenceAvatar,
  Surface,
  TabBar,
  type AvatarStackPerson,
} from '@canopy/ui-shared/components';
import { LiveShareViewerBar } from '@canopy/ui-app/sharing';
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { z } from 'zod';
import { LiveShareFilesPanel } from './LiveShareFilesPanel';
import { forgetLiveShareRoots } from './live-share-roots';
import {
  LIVE_SHARE_COMMENTS_SUBSCRIPTION,
  LIVE_SHARE_TRANSCRIPT_SUBSCRIPTION,
  LiveShareChatView,
} from './LiveShareChatView';
import { LiveShareFollowGrid } from './LiveShareFollowGrid';
import {
  followLiveShareOwner,
  setLiveShareFollowing,
  useLiveShareFollowStore,
} from './live-share-follow';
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

/** A connection state, centred: the shared empty state (CAN-10560). */
function CenterState({
  mark,
  title,
  detail,
  children,
}: {
  /** The owner's avatar, when the state is about their computer. */
  readonly mark?: JSX.Element;
  readonly title: string;
  readonly detail?: string;
  readonly children?: JSX.Element;
}): JSX.Element {
  return (
    <div
      className="flex flex-1 items-center justify-center p-8"
      data-testid="live-share-state"
    >
      <EmptyState
        inset="none"
        {...(mark !== undefined && { icon: mark })}
        title={title}
        {...(detail !== undefined && { subtitle: detail })}
        {...(children !== undefined && { action: children })}
      />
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
      forgetLiveShareRoots(grantId);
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

  const following = useLiveShareFollowStore(
    (state) => state.following[grantId] ?? true,
  );
  // The owner's sidebar context row, from their latest layout (CAN-10739).
  // An owner on an earlier version sends none, and the bar shows none.
  const context = useLiveShareFollowStore(
    (state) => state.latest[grantId]?.context ?? null,
  );
  const hereByChat = useLiveShareViewerStore(
    (state) => state.hereByChat[grantId],
  );
  const keyedPeople = useLiveShareViewerStore((state) => state.people[grantId]);
  const readerName =
    useCanopyCloudAccountState().account?.account?.name?.trim() || null;
  // The other people in the chats this view has open: everyone in them the
  // share names, but the reader.
  const others = useMemo((): readonly AvatarStackPerson[] => {
    const keys = new Set(Object.values(hereByChat ?? {}).flat());
    return (keyedPeople ?? []).flatMap((person) =>
      keys.has(person.key) &&
      typeof person.name === 'string' &&
      person.name !== readerName
        ? [{ id: person.key, name: person.name, image: person.image ?? null }]
        : [],
    );
  }, [hereByChat, keyedPeople, readerName]);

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
        mark={
          <PresenceAvatar
            size="xl"
            name={ownerName}
            image={row?.ownerImage ?? null}
            presence="away"
            presenceLabel="Owner's computer is offline"
          />
        }
        title={`${ownerName}'s computer is offline`}
        detail="You can view it when it's back online."
      >
        {closeButton}
      </CenterState>
    );
  if (status === 'connecting' && !loaded)
    return (
      <CenterState
        mark={
          <PresenceAvatar
            size="xl"
            name={ownerName}
            image={row?.ownerImage ?? null}
            presence={null}
          />
        }
        title={`Connecting to ${ownerName}'s computer…`}
      >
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
          <LiveShareViewerBar
            title={connection?.title ?? row?.title ?? ''}
            ownerName={ownerName}
            ownerImage={row?.ownerImage ?? null}
            entryName={row?.entryName ?? null}
            // Only a worktree has a branch and pull request (CAN-10742): a
            // Cowork share shows no context row, even from an owner whose
            // layout carries one. Every listed row names its kind, and a
            // share opens from its row (Join waits for it to be listed), so
            // a worktree's row shows once the list has it.
            context={row?.kind === 'worktree' ? context : null}
            connected={status === 'connected'}
            reconnecting={reconnecting}
            notUpdating={!reconnecting && updatesEnded}
            follow={
              follows
                ? {
                    following,
                    onFollow: (): void => followLiveShareOwner(grantId),
                    onStopFollowing: (): void =>
                      setLiveShareFollowing(grantId, false),
                  }
                : null
            }
            others={others}
            // The stack's people come from the room: an owner on an earlier
            // version serves none, so its count stays.
            {...(!serves.includes(LIVE_SHARE_HELLO_FEATURES.room) &&
              connection?.viewing !== undefined && {
                fallbackCount: connection.viewing,
              })}
            onClose={closeLiveShare}
          />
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
