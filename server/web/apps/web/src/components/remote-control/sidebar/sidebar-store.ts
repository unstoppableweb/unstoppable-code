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
  /** Host details that are neither data-tier policy nor route-owned frame chrome. */
  readonly surfaceProps: SidebarSurfaceValueProps;
  /**
   * Legs (`cloud`, `remote-control`) whose rows `snapshot` fully represents.
   * The footer's other-context updates reconcile only these (CAN-3522);
   * absent means none, so nothing is treated as vanished.
   */
  readonly activitySources?: readonly ContextActivitySource[];
  /**
   * Live owners only: the owner's cloud rows alone (Remote Control rows are
   * re-admitted through the baseline's own liveness check). Handed back when
   * the owner releases, so the next route paints them instead of a skeleton
   * until the baseline answers. See `getReleaseSeed`.
   */
  readonly releaseSeed?: RemoteControlSessionShellState | null;
  /**
   * Baseline only: hand a Bots row to `/chat`. The rail lists the app-wide
   * Bots read with these; `/chat` passes its own Bots section instead.
   */
  readonly botsHandOff?: SidebarBotsHandOff;
}

export interface SidebarValue extends SidebarValueInput {
  readonly tier: SidebarTier;
}

export type SidebarBaselinePatch = Partial<SidebarValueInput>;

/** Route-owned chrome requests, published by the route and read by the frame. */
export interface SidebarChrome {
  readonly railHidden: boolean;
  readonly railOverride: ReactNode | null;
  readonly ownsMobileTopBar: boolean;
  /**
   * `/chat` deliberately remains outside a size container until New Task's
   * fixed scrim is portalled to `document.body`. A `100cqh` child there thus
   * measures against a different box from other protected routes.
   */
  readonly contentContainment: 'size' | 'none';
  /**
   * The settings navigation, published by the settings route that owns it.
   * The frame renders it only on `settings` routes; until it arrives there,
   * the frame reserves the rail's geometry rather than showing the main rail.
   * Main routes ignore it, and `railOverride` is ignored on settings routes.
   */
  readonly settingsNav: ReactNode | null;
  readonly activeNavKey?: SidebarRoutedNavKey;
  /**
   * Returns the section behind `activeNavKey` to its root when its current
   * row is clicked, beyond what routing to the row's href resets. `attention`
   * is whether the row's dot showed.
   */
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
  /** Claim changes are rare; the provider subscribes only to this. */
  subscribeClaim(listener: () => void): () => void;
  getTier(): SidebarTier;
  publishBaseline(patch: SidebarBaselinePatch): void;
  /**
   * The provider's first-render baseline, applied during that render so the
   * server HTML (and the hydration pass) paint the rail's brand row, account
   * menu and handlers instead of the placeholder value. Applies once; later
   * values go through `publishBaseline`. Does not notify: nothing has read
   * the store yet.
   */
  seedBaseline(value: SidebarValueInput): void;
  /**
   * Claim the live tier. Releasing hands the owner's last published
   * `releaseSeed` to the baseline (`getReleaseSeed`).
   */
  claimLive(owner: symbol): () => void;
  /** Cloud rows the last live owner handed back on release; claim listeners fire. */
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

/**
 * Loading is monotonic: once the rail has painted its skeleton, a later
 * `waiting` (which renders nothing) would blank it and the next `loading`
 * would bring the skeleton back. Hold the skeleton until there is content.
 */
function holdPaintedLoading(
  painted: SidebarValue,
  next: SidebarValueInput,
): SidebarValueInput {
  return painted.contentState === 'loading' && next.contentState === 'waiting'
    ? { ...next, contentState: 'loading' }
    : next;
}

/**
 * A live owner that is still hydrating has nothing to show. While the rail
 * already shows baseline rows, adopting it would swap those rows for a blank
 * or a skeleton and then back to the same rows, so the baseline stays painted
 * until the live projection has an answer of its own.
 */
function liveStillHydrating(value: SidebarValueInput): boolean {
  return value.contentState === 'waiting' || value.contentState === 'loading';
}

/**
 * Baseline rows kept on screen for a live owner that is still hydrating. What
 * the rail shows stays the baseline's; what a click does is the live owner's.
 * The baseline's handlers hand a selection to `/chat` through an intent that
 * `/chat` reads only when it mounts, and the live owner is that `/chat`,
 * already mounted, so a click routed through them would go nowhere.
 */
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
  // Whether the painted value is the live one. A claimed but still hydrating
  // owner keeps the baseline rows painted (`liveStillHydrating`).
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
            // A baseline that never answered (it stood by while `/chat` owned
            // the rail) would paint a skeleton for the one render before the
            // provider republishes it from `seed`. Keep the rows on screen
            // with the baseline's handlers until then.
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
            // Retained rows carried the owner's handlers (`retainRows`).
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
