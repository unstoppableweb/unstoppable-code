import {
  type JSX,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  LiveShareLayoutWatchItemSchema,
  type LiveShareLayout,
  type LiveShareLayoutTab,
} from '@canopy/protocol/canopy-core';
import { LIVE_SHARE_HELLO_FEATURES } from '@canopy/protocol/remote-control';
import {
  PanelGridSurface,
  type PanelGridSurfaceServices,
} from '@canopy/ui-app/panel-grid-surface';
import { EmptyStateRow } from '@canopy/ui-shared/components';
import { FileTypeIcon } from '@canopy/ui-shared/icons';
import {
  ChatIcon,
  FilesIcon,
  GlobeIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type {
  PanelContentProps,
  PanelTabModel,
} from '@canopy/ui-shared/panels';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { z } from 'zod';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';
import { LiveShareChatView } from './LiveShareChatView';
import { LiveShareFileTree, LiveShareFileView } from './LiveShareFilesPanel';
import { LiveShareFollowedBrowser } from './LiveShareFollowedBrowser';
import { forgetLiveShareFollowedPages } from './followed-pages';
import {
  LIVE_SHARE_LAYOUT_PROJECT_ID,
  appliedLiveShareSignature,
  applyLiveShareLayout,
  applyingLiveShareLayout,
  disposeLiveShareFollow,
  layoutSignature,
  liveShareLayoutKey,
  liveShareTab,
  openLiveShareLocalFile,
  receiveLiveShareLayout,
  registerLiveShareFollowHandler,
  restartLiveShareRevisions,
  setLiveShareFollowing,
  useLiveShareFollowStore,
} from './live-share-follow';
import { onLiveShareFrames } from './live-share-viewer-store';
import { useLiveShareView } from './live-share-view-context';

/*
 * A viewer's share on the real panel grid (CAN-10565, docs/live-share.md):
 * the owner's layout, as its layout stream sends it, on the shared grid,
 * read-only. Chats, saved files, the file explorer and the browser render
 * from live share's reads. The viewer follows the owner by default; any
 * change they make to the layout stops following, and "Follow <owner>"
 * brings the owner's current layout back.
 */

const LAYOUT_SUBSCRIPTION = 'layout';

const FrameSchema = z.object({
  kind: z.literal('item'),
  item: LiveShareLayoutWatchItemSchema,
});

function baseName(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] || path;
}

function browserTitle(
  tab: Extract<LiveShareLayoutTab, { kind: 'browser' }>,
): string {
  const { target } = tab;
  if (target.kind === 'file') return baseName(target.relativePath);
  // Core sent a URL it parsed; the tab names its host.
  return URL.canParse(target.url) ? new URL(target.url).host : 'Browser';
}

/** The grid while the owner shows nothing shared: their first chat. */
function fallbackLayout(chatId: string): LiveShareLayout {
  return {
    revision: 1,
    root: {
      type: 'leaf',
      groupId: 'fallback',
      tabs: [{ tabId: 'fallback-chat', kind: 'chat', chatId }],
      activeTabId: 'fallback-chat',
      size: 1,
    },
    orientation: 1,
    activeGroupId: 'fallback',
    maximizedGroupId: null,
  };
}

export function LiveShareFollowGrid({
  serves,
}: {
  /** What the owner's computer serves this view. */
  readonly serves: readonly string[];
}): JSX.Element {
  const view = useLiveShareView();
  const { grantId, status, ownerName, chats } = view;
  const key = liveShareLayoutKey(grantId);
  const container = useRef<HTMLDivElement | null>(null);
  const following = useLiveShareFollowStore(
    (state) => state.following[grantId] ?? true,
  );
  const latest = useLiveShareFollowStore((state) => state.latest[grantId]);
  const hasLayout = usePanelLayoutStore(
    (state) => state.layouts[key] !== undefined,
  );
  const [nothingShown, setNothingShown] = useState(false);
  const servesTunnel = serves.includes(LIVE_SHARE_HELLO_FEATURES.tunnel);

  // The view follows from the start, and its layout goes when it closes.
  useEffect(() => {
    setLiveShareFollowing(grantId, true);
    return (): void => {
      forgetLiveShareFollowedPages(grantId);
      disposeLiveShareFollow(grantId);
    };
  }, [grantId]);

  // The owner's layout stream, opened again after each reconnect.
  useEffect(() => {
    if (status !== 'connected') return undefined;
    restartLiveShareRevisions(grantId);
    const stop = onLiveShareFrames(grantId, (subscriptionId, frame) => {
      if (subscriptionId !== LAYOUT_SUBSCRIPTION) return;
      const parsed = FrameSchema.safeParse(frame);
      if (parsed.success)
        receiveLiveShareLayout(grantId, parsed.data.item.layout);
    });
    void window.api.liveShare
      .viewer({
        type: 'subscribe',
        grantId,
        subscriptionId: LAYOUT_SUBSCRIPTION,
        operation: 'core.liveShareHost.layout.watch',
        params: {},
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-viewer' });
      });
    return (): void => {
      stop();
      void window.api.liveShare.viewer({
        type: 'unsubscribe',
        grantId,
        subscriptionId: LAYOUT_SUBSCRIPTION,
      });
    };
  }, [grantId, status]);

  const size = useCallback((): { width: number; height: number } => {
    const box = container.current?.getBoundingClientRect();
    return {
      width: Math.max(1, Math.round(box?.width ?? window.innerWidth)),
      height: Math.max(1, Math.round(box?.height ?? window.innerHeight)),
    };
  }, []);

  // Following: each layout replaces the viewer's. With nothing shared to
  // show, the owner's first chat shows instead of an empty grid.
  const firstChat = chats[0]?.chatId ?? null;
  useEffect(() => {
    if (!following) return;
    if (latest && applyLiveShareLayout(grantId, latest, size())) {
      setNothingShown(false);
      return;
    }
    if (usePanelLayoutStore.getState().layouts[key] !== undefined) return;
    if (firstChat === null) {
      setNothingShown(latest !== undefined);
      return;
    }
    applyLiveShareLayout(grantId, fallbackLayout(firstChat), size());
    setNothingShown(false);
  }, [firstChat, following, grantId, key, latest, size]);

  // A change the viewer made to the layout stops following; a resize, or a
  // focus moving between groups, doesn't (see `layoutSignature`).
  useEffect(
    () =>
      usePanelLayoutStore.subscribe((state, previous) => {
        const layout = state.layouts[key];
        if (layout === previous.layouts[key] || applyingLiveShareLayout())
          return;
        if (layout === undefined) return;
        if (layoutSignature(layout) === appliedLiveShareSignature(grantId))
          return;
        setLiveShareFollowing(grantId, false);
      }),
    [grantId, key],
  );

  const follow = useCallback((): void => {
    setLiveShareFollowing(grantId, true);
    const current = useLiveShareFollowStore.getState().latest[grantId];
    if (current) applyLiveShareLayout(grantId, current, size());
  }, [grantId, size]);
  // The viewer's bar holds the Follow control; it asks here.
  useEffect(
    () => registerLiveShareFollowHandler(grantId, follow),
    [follow, grantId],
  );

  const services = useMemo((): PanelGridSurfaceServices => {
    const tabOf = (panelId: string): LiveShareLayoutTab | undefined =>
      liveShareTab(grantId, panelId);
    const title = (tab: PanelTabModel): string => {
      const shown = tabOf(tab.panelId);
      switch (shown?.kind) {
        case 'chat':
          return (
            chats.find((chat) => chat.chatId === shown.chatId)?.title || 'Chat'
          );
        case 'file':
          return baseName(shown.relativePath);
        case 'file-explorer':
          return 'Files';
        case 'browser':
          return browserTitle(shown);
        default:
          return tab.title;
      }
    };
    const icon = (tab: PanelTabModel): ReactNode => {
      const shown = tabOf(tab.panelId);
      switch (shown?.kind) {
        case 'chat':
          return <ChatIcon size="sm" aria-hidden="true" />;
        case 'file':
          // The owner's file tabs show the file type's icon (CAN-10739).
          return (
            <FileTypeIcon
              filename={baseName(shown.relativePath)}
              size="sm"
              className="shrink-0"
            />
          );
        case 'file-explorer':
          return <FilesIcon size="sm" aria-hidden="true" />;
        case 'browser':
          return <GlobeIcon size="sm" aria-hidden="true" />;
        default:
          return null;
      }
    };
    const content = ({ panelId, isVisible }: PanelContentProps): ReactNode => {
      const tab = tabOf(panelId);
      const live = status === 'connected';
      switch (tab?.kind) {
        case 'chat':
          return <LiveShareChatView chatId={tab.chatId} />;
        case 'file':
          return (
            <LiveShareFileView
              grantId={grantId}
              live={live}
              fileRootId={tab.fileRootId}
              relativePath={tab.relativePath}
              {...(tab.dirty && { unsavedBy: ownerName })}
            />
          );
        case 'file-explorer':
          return (
            <LiveShareFileTree
              grantId={grantId}
              live={live}
              openPath={null}
              onOpenFile={(fileRootId, relativePath): void =>
                openLiveShareLocalFile(grantId, { fileRootId, relativePath })
              }
            />
          );
        case 'browser':
          return (
            <LiveShareFollowedBrowser
              tabId={tab.tabId}
              target={tab.target}
              visible={isVisible}
              servesTunnel={servesTunnel}
            />
          );
        default:
          return null;
      }
    };
    return {
      renderPanelContent: content,
      renderTabIcon: icon,
      renderCollapsedTabIcon: icon,
      renderTabLabel: (tab): ReactNode => (
        <span className={POSTHOG_REPLAY_MASK_CLASS}>{title(tab)}</span>
      ),
      getTabTitle: title,
      isTabTitlePrivate: (): boolean => true,
      renderTabTooltip: (tab): ReactNode => title(tab),
      renderTabTrailing: (): ReactNode => null,
      canDragTab: (): boolean => true,
      // The layout is applied before the grid mounts; nothing to load.
      ensureLayout: (): Promise<void> => Promise.resolve(),
      activateBoundBrowserPanel: (): void => undefined,
      onBrowserViewBoundsInvalidated: (): void => undefined,
      onPopOutGroup: (): void => undefined,
      onCloseTab: (layoutKey, groupId, panelId): void =>
        usePanelLayoutStore.getState().closeTab(layoutKey, groupId, panelId),
      onCloseTabs: (layoutKey, groupId, panelIds): void =>
        usePanelLayoutStore.getState().closeTabs(layoutKey, groupId, panelIds),
      renderAddTabMenu: (): ReactNode => null,
      hideAddTab: true,
    };
  }, [chats, grantId, ownerName, servesTunnel, status]);

  return (
    <div
      ref={container}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="live-share-follow-grid"
      data-following={following ? 'true' : 'false'}
    >
      {hasLayout ? (
        <PanelGridSurface
          projectId={LIVE_SHARE_LAYOUT_PROJECT_ID}
          worktreeId={grantId}
          hostState={{ viewModeReady: true, visible: true }}
          includeAuxWindowContent={false}
          services={services}
        />
      ) : nothingShown ? (
        <EmptyStateRow
          title={`${ownerName} isn't showing anything you can see yet.`}
        />
      ) : null}
    </div>
  );
}
