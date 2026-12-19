'use client';

import {
  SidebarListMemoryContext,
  sidebarSectionsListMemory,
} from '@canopy/ui-app/sidebar';
import { RemoteControlMobileTopBar } from '../remote-control-mobile-top-bar';

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import { usePathname } from 'next/navigation';
import {
  Surface,
  MobileTopBarButton,
  ResizeRailIndicator,
  Sheet,
  useIsMobile,
} from '@canopy/ui-shared/components';
import { Menu } from '@canopy/ui-shared/icons/AppIcons';
import { AppContentScrollProvider } from '@/components/remote-control/app-content-scroll';
import { isChatRoutePathname } from '@/lib/chat-route';
import {
  PANEL_RESIZE_MAX_FRACTION,
  usePanelResize,
} from '@/components/remote-control/use-panel-resize';
import {
  SIDEBAR_RAIL_INITIAL_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
} from '@/components/remote-control/sidebar-rail-width';
import { resolveRailTreatment } from '@/components/remote-control/shell-rail';
import { useSharedContainerOwnerDepartures } from '../use-shared-container-owner-departures';
import { AppSidebar } from './AppSidebar';
import { RemoteControlSearchPaletteHost } from './remote-control-search-palette';
import { useSidebarSectionsStore, useSidebarStore } from './sidebar-context';
import {
  useSidebarChromeValue,
  useSidebarDrawerOpen,
  useSidebarValue,
} from './use-sidebar-live-source';

interface ResizableSidebarDividerProps {
  readonly containerRef: RefObject<HTMLDivElement | null>;
}

function persistSidebarWidth(widthPx: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(widthPx));
  } catch {
    // Width persistence is optional in hardened/private browser contexts.
  }
}

function ResizableSidebarDivider({
  containerRef,
}: ResizableSidebarDividerProps): JSX.Element {
  const { onPointerDown, isResizing } = usePanelResize({
    containerRef,
    side: 'left',
    cssVariable: '--worktree-panel-width',
    onResizeEnd: persistSidebarWidth,
  });
  return (
    <div
      className="group hidden w-2 shrink-0 cursor-col-resize touch-none select-none items-stretch justify-center lg:flex"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize navigation"
      tabIndex={-1}
      onPointerDown={onPointerDown}
      data-resizing={isResizing ? 'true' : undefined}
      data-testid="remote-control-sidebar-divider"
    >
      <ResizeRailIndicator active={isResizing} />
    </div>
  );
}

// The persisted width is restored before first paint by the root layout's
// inline script (`buildSidebarWidthRestoreScript`), so the server-rendered
// frame already opens at it.
const frameStyle: CSSProperties & Record<'--worktree-panel-width', string> = {
  '--worktree-panel-width': SIDEBAR_RAIL_INITIAL_WIDTH,
};

/** Keep Chat's notice polling mounted when the mobile drawer closes. */
function ChatOwnerDeparturePolling(): null {
  const { sharedWorkspaceIds, hiddenWorktreeIds } =
    useSidebarValue().surfaceProps;
  // A change in the shared rows can signal a revocation before the next poll.
  const sharedRowsKey = [sharedWorkspaceIds, hiddenWorktreeIds]
    .map((ids) => [...(ids ?? [])].sort().join('\0'))
    .join('\0\0');
  useSharedContainerOwnerDepartures(sharedRowsKey, true);
  return null;
}

/**
 * One frame for every authenticated protected route.
 *
 * `children` stays an explicit prop rather than being read through another
 * context. Drawer and resize state re-render this frame; preserving the same
 * child element lets React keep the route subtree out of those chrome-only
 * updates.
 */
export function SidebarFrame({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  const pathname = usePathname();
  const store = useSidebarStore();
  const sections = useSidebarSectionsStore();
  const [ownListMemory] = useState(() => new Map<string, number>());
  const listMemory = useMemo(
    () =>
      sections === undefined
        ? ownListMemory
        : sidebarSectionsListMemory(sections),
    [sections, ownListMemory],
  );
  const chrome = useSidebarChromeValue();
  const drawerOpen = useSidebarDrawerOpen();
  const isMobile = useIsMobile();
  const rowRef = useRef<HTMLDivElement | null>(null);
  const drawerContentRef = useRef<HTMLDivElement | null>(null);
  const [contentElement, setContentElement] = useState<HTMLElement | null>(
    null,
  );

  useLayoutEffect(() => {
    store.closeDrawer();
  }, [pathname, isMobile, store]);

  useLayoutEffect(() => {
    if (chrome.railHidden) store.closeDrawer();
  }, [chrome.railHidden, store]);

  // Route treatment wins over published chrome. A hidden route drops every
  // piece of navigation even while an outgoing route's override is still
  // published; a settings route shows only the settings navigation, reserving
  // the rail's geometry (never the main rail) until its publisher arrives.
  const treatment = resolveRailTreatment(pathname);
  const railHidden =
    treatment === 'hidden' || (treatment === 'main' && chrome.railHidden);
  const sidebarContent: ReactNode =
    treatment === 'settings'
      ? chrome.settingsNav
      : (chrome.railOverride ?? (
          <AppSidebar variant={isMobile ? 'drawer' : 'rail'} />
        ));
  // The drawer's sidebar unmounts when it closes (on every navigation),
  // which reset its project lists to their first page and its Chats list to
  // its cap. How far each list was opened is kept here, above the drawer.
  const sidebar: ReactNode =
    sidebarContent === null || sidebarContent === undefined ? (
      sidebarContent
    ) : (
      <SidebarListMemoryContext.Provider value={listMemory}>
        {sidebarContent}
      </SidebarListMemoryContext.Provider>
    );
  const showRail = !isMobile && !railHidden;
  // The drawer, and the menu button that opens it, exist only once there is
  // usable navigation to put in them.
  const drawerAvailable = isMobile && !railHidden && sidebar !== null;
  const settingsDrawerOpen =
    treatment === 'settings' && drawerAvailable && drawerOpen;
  const showTopBar =
    isMobile &&
    treatment !== 'hidden' &&
    (treatment === 'settings' || !chrome.ownsMobileTopBar);

  useLayoutEffect(() => {
    if (!drawerAvailable) store.closeDrawer();
  }, [drawerAvailable, store]);

  useLayoutEffect(() => {
    const drawer = drawerContentRef.current;
    if (!settingsDrawerOpen || !drawer) return;

    const previousFocus = document.activeElement;
    // Settings navigation contains a Back button and enabled destination
    // links. Disabled destinations are inert spans and are never focus stops.
    const controls = 'button:not(:disabled), a[href]';
    (drawer.querySelector<HTMLElement>(controls) ?? drawer).focus();

    const containTab = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab') return;
      const items = drawer.querySelectorAll<HTMLElement>(controls);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) {
        event.preventDefault();
        drawer.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    drawer.addEventListener('keydown', containTab);
    return () => {
      drawer.removeEventListener('keydown', containTab);
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [settingsDrawerOpen]);

  // `scrollbar-gutter: stable` reserves the scrollbar's width whether or not
  // the page scrolls, as desktop's `.page-scroll-gutter` does, so centered
  // pages never shift when content starts to overflow.
  const contentClassName = [
    'min-h-0 min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]',
    chrome.contentContainment === 'size' ? '[container-type:size]' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="remote-control-sidebar-frame"
    >
      {isChatRoutePathname(pathname) ? <ChatOwnerDeparturePolling /> : null}
      {showTopBar ? (
        <RemoteControlMobileTopBar inset="compact">
          {drawerAvailable ? (
            <MobileTopBarButton
              onClick={store.openDrawer}
              aria-label="Open navigation"
              data-testid="remote-control-mobile-menu-button"
            >
              <Menu size={20} aria-hidden="true" />
            </MobileTopBarButton>
          ) : null}
        </RemoteControlMobileTopBar>
      ) : null}

      <div
        ref={rowRef}
        className="flex min-h-0 min-w-0 flex-1"
        style={frameStyle}
        data-testid="remote-control-sidebar-row"
      >
        {showRail ? (
          <aside
            className="h-full shrink-0"
            style={{
              width: 'var(--worktree-panel-width)',
              maxWidth: `${PANEL_RESIZE_MAX_FRACTION * 100}%`,
            }}
            data-testid="remote-control-sidebar-column"
            data-rail-treatment={treatment}
            aria-busy={sidebar === null ? true : undefined}
          >
            {sidebar ?? (
              <Surface
                variant="rail"
                extent="parent"
                className="w-full"
                aria-hidden="true"
                data-testid="remote-control-sidebar-pending"
              />
            )}
          </aside>
        ) : null}
        {showRail ? <ResizableSidebarDivider containerRef={rowRef} /> : null}
        <div
          ref={setContentElement}
          className={contentClassName}
          data-testid="remote-control-app-content"
        >
          <AppContentScrollProvider element={contentElement}>
            {children}
          </AppContentScrollProvider>
        </div>
      </div>

      <Sheet
        side="left"
        open={drawerAvailable && drawerOpen}
        onClose={store.closeDrawer}
        ariaLabel="Navigation"
        dataTestId="remote-control-mobile-drawer"
        widthClassName="w-[85vw] max-w-sm"
      >
        <div
          ref={drawerContentRef}
          tabIndex={-1}
          className="flex h-full min-h-0 flex-col"
        >
          {sidebar}
        </div>
      </Sheet>
      {/* Cmd+K on every route the frame owns, signed in or not. */}
      <RemoteControlSearchPaletteHost />
    </div>
  );
}
