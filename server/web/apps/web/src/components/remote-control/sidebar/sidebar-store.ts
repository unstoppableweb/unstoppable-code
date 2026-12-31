import type { ReactNode } from 'react';
import type { SidebarBotsHandOff } from './baseline-bots-section';
import type {
  ContextActivitySource,
  SidebarChatSearchResult,
  SidebarChatSearchWorktreeChat,
  SidebarSelection,
  SidebarSurfaceProps,
} from '@canopy/ui-app';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import type { SidebarMutationPolicy } from './sidebar-policy';
import type { SidebarRoutedNavKey } from '../sidebar-nav-actions';

export type SidebarTier = 'baseline' | 'live';
export type SidebarLegMode = 'active' | 'standby' | 'off';

export type SidebarSurfaceValueProps = Partial<
  Omit<
    SidebarSurfaceProps,
    | 'variant'
    | 'snapshot'
    | 'selection'
    | 'contentState'
    | 'capabilities'
    | 'capabilitiesFor'
    | 'chrome'
    | 'rowPresentation'
    | 'chatSearch'
  >
>;

export interface SidebarValueInput {
  readonly snapshot: RemoteControlSessionShellState | null;
  readonly contentState: SidebarSurfaceProps['contentState'];
  readonly selection: SidebarSelection;
  readonly policy: SidebarMutationPolicy;
  readonly chatSearchHydrating: boolean;
  readonly worktreeChats: readonly SidebarChatSearchWorktreeChat[];
  readonly onChatSearchSelect: (result: SidebarChatSearchResult) => void;
  readonly surfaceProps: SidebarSurfaceValueProps;
  readonly activitySources?: readonly ContextActivitySource[];
  readonly releaseSeed?: RemoteControlSessionShellState | null;
  readonly botsHandOff?: SidebarBotsHandOff;
}

export interface SidebarValue extends SidebarValueInput {
  readonly tier: SidebarTier;
}

export type SidebarBaselinePatch = Partial<SidebarValueInput>;

export interface SidebarChrome {
  readonly railHidden: boolean;
  readonly railOverride: ReactNode | null;
  readonly ownsMobileTopBar: boolean;
  readonly contentContainment: 'size' | 'none';
  readonly settingsNav: ReactNode | null;
  readonly activeNavKey?: SidebarRoutedNavKey;
  readonly onReturnToRoot?: (attention: boolean) => void;
}

export const DEFAULT_SIDEBAR_CHROME: SidebarChrome = {
  railHidden: false,
  railOverride: null,
  ownsMobileTopBar: false,
  contentContainment: 'size',
  settingsNav: null,
};

export interface SidebarChromeScope {
  readonly path: string;
  readonly descendants: boolean;
}

export function sidebarChromeScopeMatches(
  scope: SidebarChromeScope,
  pathname: string | null,
): boolean {
  const path = (pathname?.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '');
  return (
    path === scope.path ||
    (scope.descendants && path.startsWith(`${scope.path}/`))
  );
}

export interface SidebarStore {
  subscribeValue(listener: () => void): () => void;
  getValue(): SidebarValue;
  subscribeClaim(listener: () => void): () => void;
  getTier(): SidebarTier;
  publishBaseline(patch: SidebarBaselinePatch): void;
  seedBaseline(value: SidebarValueInput): void;
  claimLive(owner: symbol): () => void;
  getReleaseSeed(): RemoteControlSessionShellState | null;
  publishLive(owner: symbol, value: SidebarValueInput): void;
  subscribeChrome(listener: () => void): () => void;
  getChrome(pathname?: string | null): SidebarChrome;
  setDefaultChrome(chrome: SidebarChrome): void;
  publishChrome(
    owner: symbol,
    chrome: Partial<SidebarChrome>,
    scope?: SidebarChromeScope,
  ): void;
  clearChrome(owner: symbol): void;
  subscribeDrawer(listener: () => void): () => void;
  getDrawerOpen(): boolean;
  openDrawer(): void;
  closeDrawer(): void;
}

function emit(listeners: ReadonlySet<() => void>): void {
  for (const listener of listeners) listener();
}

function holdPaintedLoading(
  painted: SidebarValue,
  next: SidebarValueInput,
): SidebarValueInput {
  return painted.contentState === 'loading' && next.contentState === 'waiting'
    ? { ...next, contentState: 'loading' }
    : next;
}

function liveStillHydrating(value: SidebarValueInput): boolean {
  return value.contentState === 'waiting' || value.contentState === 'loading';
}

function retainRows(
  painted: SidebarValueInput,
  owner: SidebarValueInput,
): SidebarValue {
  return {
    ...owner,
    snapshot: painted.snapshot,
    contentState: painted.contentState,
    activitySources: painted.activitySources ?? [],
    chatSearchHydrating: painted.chatSearchHydrating,
    worktreeChats: painted.worktreeChats,
    tier: 'baseline',
  };
}

export function createSidebarStore(
  initialBaseline: SidebarValueInput,
  initialChrome: SidebarChrome = DEFAULT_SIDEBAR_CHROME,
): SidebarStore {
  let baseline = initialBaseline;
  let liveOwner: symbol | null = null;
  let live: SidebarValueInput | null = null;
  let liveAdopted = false;
  let releaseSeed: RemoteControlSessionShellState | null = null;
  let seeded = false;
  let defaultChrome = initialChrome;
  let chromeOwner: symbol | null = null;
  let chromeScope: SidebarChromeScope | null = null;
  let chromePatch: Partial<SidebarChrome> = {};
  let chrome = initialChrome;
  let drawerOpen = false;
  let currentValue: SidebarValue = { ...initialBaseline, tier: 'baseline' };

  const valueListeners = new Set<() => void>();
  const claimListeners = new Set<() => void>();
  const chromeListeners = new Set<() => void>();
  const drawerListeners = new Set<() => void>();

  const getTier = (): SidebarTier => (live === null ? 'baseline' : 'live');
  const getValue = (): SidebarValue => currentValue;

  return {
    subscribeValue(listener) {
      valueListeners.add(listener);
      return () => valueListeners.delete(listener);
    },
    getValue,
    subscribeClaim(listener) {
      claimListeners.add(listener);
      return () => claimListeners.delete(listener);
    },
    getTier,
    getReleaseSeed: () => releaseSeed,
    seedBaseline(value) {
      if (seeded) return;
      seeded = true;
      baseline = value;
      if (live === null) currentValue = { ...value, tier: 'baseline' };
    },
    publishBaseline(patch) {
      baseline = { ...baseline, ...patch };
      if (!liveAdopted) {
        const painted = holdPaintedLoading(currentValue, baseline);
        currentValue =
          live === null
            ? { ...painted, tier: 'baseline' }
            : retainRows(painted, live);
        emit(valueListeners);
      }
    },
    claimLive(owner) {
      if (liveOwner !== null && liveOwner !== owner) {
        if (process.env.NODE_ENV !== 'production') {
          throw new Error('Sidebar store already has a live owner.');
        }
        return (): void => {};
      }
      liveOwner = owner;
      let released = false;
      return (): void => {
        if (released || liveOwner !== owner) return;
        released = true;
        const seed = live?.releaseSeed ?? null;
        const wasLive = live !== null;
        const wasAdopted = liveAdopted;
        liveOwner = null;
        live = null;
        liveAdopted = false;
        if (seed !== null) releaseSeed = seed;
        if (wasLive) {
          if (wasAdopted) {
            const keepRows =
              seed !== null &&
              baseline.snapshot === null &&
              currentValue.snapshot !== null;
            currentValue = keepRows
              ? {
                  ...baseline,
                  snapshot: currentValue.snapshot,
                  contentState: currentValue.contentState,
                  activitySources: [],
                  tier: 'baseline',
                }
              : { ...baseline, tier: 'baseline' };
          } else {
            currentValue = { ...baseline, tier: 'baseline' };
          }
          emit(claimListeners);
          emit(valueListeners);
        }
      };
    },
    publishLive(owner, value) {
      if (liveOwner !== owner) {
        if (process.env.NODE_ENV === 'production') return;
        throw new Error('Only the live sidebar owner may publish.');
      }
      const first = live === null;
      live = value;
      if (
        !liveAdopted &&
        currentValue.contentState === 'ready' &&
        liveStillHydrating(value)
      ) {
        currentValue = retainRows(currentValue, value);
        if (first) emit(claimListeners);
        emit(valueListeners);
        return;
      }
      liveAdopted = true;
      currentValue = {
        ...holdPaintedLoading(currentValue, live),
        tier: 'live',
      };
      if (first) emit(claimListeners);
      emit(valueListeners);
    },
    subscribeChrome(listener) {
      chromeListeners.add(listener);
      return () => chromeListeners.delete(listener);
    },
    getChrome: (pathname) =>
      pathname !== undefined &&
      chromeScope !== null &&
      !sidebarChromeScopeMatches(chromeScope, pathname)
        ? defaultChrome
        : chrome,
    setDefaultChrome(next) {
      defaultChrome = next;
      const nextChrome = { ...defaultChrome, ...chromePatch };
      if (Object.is(chrome, nextChrome)) return;
      chrome = nextChrome;
      emit(chromeListeners);
    },
    publishChrome(owner, patch, scope) {
      if (chromeOwner !== null && chromeOwner !== owner) {
        if (process.env.NODE_ENV !== 'production') {
          throw new Error('Sidebar store already has a chrome owner.');
        }
        return;
      }
      chromeOwner = owner;
      chromeScope = scope ?? null;
      chromePatch = patch;
      chrome = { ...defaultChrome, ...patch };
      emit(chromeListeners);
    },
    clearChrome(owner) {
      if (chromeOwner !== owner) return;
      chromeOwner = null;
      chromeScope = null;
      chromePatch = {};
      chrome = defaultChrome;
      emit(chromeListeners);
    },
    subscribeDrawer(listener) {
      drawerListeners.add(listener);
      return () => drawerListeners.delete(listener);
    },
    getDrawerOpen: () => drawerOpen,
    openDrawer() {
      if (drawerOpen) return;
      drawerOpen = true;
      emit(drawerListeners);
    },
    closeDrawer() {
      if (!drawerOpen) return;
      drawerOpen = false;
      emit(drawerListeners);
    },
  };
}
