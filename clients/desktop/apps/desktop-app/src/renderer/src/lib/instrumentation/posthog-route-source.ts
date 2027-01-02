import {
  POSTHOG_APP_ADVISOR_ROUTE,
  POSTHOG_MAIN_ROUTE,
  POSTHOG_SETTINGS_ROUTE,
  POSTHOG_WORKTREE_CHAT_ROUTE,
  routeForHostedSettingsRoute,
  routeForNavigationPage,
  routeForPanelKind,
  routeForSettingsSection,
  type PostHogRoute,
} from '@canopy/desktop-instrumentation/posthog-routes';
import type { PostHogRouteSource } from '@canopy/desktop-instrumentation/types';
import { PANEL_KINDS, type PanelKind } from '@canopy/protocol/panels';
import { isCoworkChatTarget } from '@/lib/cowork';
import { getActivePanel } from '@/lib/newTabShortcut';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  getPanelLayoutViewModel,
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export type PostHogRouteSurface = 'main' | 'app-advisor';

const PANEL_KIND_MEMBERS: ReadonlySet<string> = new Set<string>(PANEL_KINDS);

function isPanelKind(kind: string): kind is PanelKind {
  return PANEL_KIND_MEMBERS.has(kind);
}

function activeLayoutKey(page: string): string | null {
  if (page === 'chat') {
    const standalone = useStandaloneChatStore.getState();
    const entryId = standalone.activeWorkEntryId;
    if (entryId === null || entryId === '') {
      return null;
    }
    const projectId = standalone.activeChatProjectId;
    return projectId === '' ? null : makeWorktreePanelKey(projectId, entryId);
  }

  if (page === 'main') {
    const selection = useChatStore.getState().selectedWorktree;
    return selection === null || isCoworkChatTarget(selection.projectId)
      ? null
      : makeWorktreePanelKey(selection.projectId, selection.worktreeId);
  }

  return null;
}

function derivePanelRoute(page: string): PostHogRoute | null {
  if (
    page === 'chat' &&
    useStandaloneChatStore.getState().archiveOverlayChatId !== null
  ) {
    return null;
  }
  const layoutKey = activeLayoutKey(page);
  if (layoutKey === null) {
    return null;
  }

  const panel = getActivePanel(layoutKey);
  if (panel === null) {
    return null;
  }

  const viewModel = getPanelLayoutViewModel(layoutKey);
  if (
    viewModel !== null &&
    viewModel.maximizedGroupId !== null &&
    viewModel.activeGroupId !== viewModel.maximizedGroupId
  ) {
    return null;
  }

  return isPanelKind(panel.kind) ? routeForPanelKind(panel.kind) : null;
}

function derivePageRoute(
  page: ReturnType<typeof useNavigationStore.getState>['activePage'],
): PostHogRoute {
  if (page !== 'main') {
    return routeForNavigationPage(page);
  }

  const selection = useChatStore.getState().selectedWorktree;
  if (selection !== null && !isCoworkChatTarget(selection.projectId)) {
    return POSTHOG_WORKTREE_CHAT_ROUTE;
  }
  return POSTHOG_MAIN_ROUTE;
}

function deriveMainSurfaceRoute(held: PostHogRoute | null): PostHogRoute {
  const nav = useNavigationStore.getState();

  if (nav.settingsOpen) {
    const hosted = nav.settingsHostedLocation;
    if (hosted !== null) {
      const hostedRoute = routeForHostedSettingsRoute(hosted.route);
      if (hostedRoute !== null) return hostedRoute;
    }
    const section = nav.settingsActiveSection;
    if (section === null) {
      return held ?? POSTHOG_SETTINGS_ROUTE;
    }
    const settingsRoute = routeForSettingsSection(section);
    if (settingsRoute !== null) {
      return settingsRoute;
    }
  }

  const page = nav.activePage;
  if (page === 'main' || page === 'chat') {
    const panelRoute = derivePanelRoute(page);
    if (panelRoute !== null) {
      return panelRoute;
    }
  }

  return derivePageRoute(page);
}

export function createAppAdvisorPostHogRouteSource(): PostHogRouteSource {
  const unsubscribe = (): void => {};
  return {
    getSnapshot: (): PostHogRoute => POSTHOG_APP_ADVISOR_ROUTE,
    subscribe: (): (() => void) => unsubscribe,
  };
}

export function createMainWindowPostHogRouteSource(): PostHogRouteSource {
  const listeners = new Set<(route: PostHogRoute) => void>();
  let storeUnsubscribers: readonly (() => void)[] | null = null;
  let current: PostHogRoute | null = null;
  let flushScheduled = false;

  function flush(): void {
    flushScheduled = false;
    if (listeners.size === 0) {
      return;
    }
    const next = deriveMainSurfaceRoute(current);
    if (next === current) {
      return;
    }
    current = next;
    Array.from(listeners).forEach((listener) => listener(next));
  }

  function scheduleFlush(): void {
    if (flushScheduled) {
      return;
    }
    flushScheduled = true;
    queueMicrotask(flush);
  }

  function attach(): void {
    if (storeUnsubscribers !== null) {
      return;
    }
    storeUnsubscribers = [
      useNavigationStore.subscribe((state, prev) => {
        if (
          state.activePage !== prev.activePage ||
          state.settingsOpen !== prev.settingsOpen ||
          state.settingsActiveSection !== prev.settingsActiveSection ||
          state.settingsHostedLocation !== prev.settingsHostedLocation
        ) {
          scheduleFlush();
        }
      }),
      useChatStore.subscribe((state, prev) => {
        if (state.selectedWorktree !== prev.selectedWorktree) {
          scheduleFlush();
        }
      }),
      useStandaloneChatStore.subscribe((state, prev) => {
        if (
          state.activeChatProjectId !== prev.activeChatProjectId ||
          state.activeWorkEntryId !== prev.activeWorkEntryId ||
          state.archiveOverlayChatId !== prev.archiveOverlayChatId
        ) {
          scheduleFlush();
        }
      }),
      usePanelLayoutStore.subscribe((state, prev) => {
        if (state.layouts !== prev.layouts) {
          scheduleFlush();
        }
      }),
    ];
  }

  function detach(): void {
    const unsubscribers = storeUnsubscribers;
    if (unsubscribers === null) {
      return;
    }
    storeUnsubscribers = null;
    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
  }

  return {
    getSnapshot(): PostHogRoute {
      if (storeUnsubscribers === null || current === null) {
        current = deriveMainSurfaceRoute(current);
      }
      return current;
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      attach();
      current ??= deriveMainSurfaceRoute(null);
      let active = true;
      return (): void => {
        if (!active) {
          return;
        }
        active = false;
        listeners.delete(listener);
        if (listeners.size === 0) {
          detach();
        }
      };
    },
  };
}

export function createPostHogRouteSource(
  surface: PostHogRouteSurface,
): PostHogRouteSource {
  return surface === 'app-advisor'
    ? createAppAdvisorPostHogRouteSource()
    : createMainWindowPostHogRouteSource();
}
