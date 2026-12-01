import type { SidebarSurfaceProps } from '@canopy/ui-app';
import type { SidebarChrome } from './sidebar/sidebar-store';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';

/** The nav rows a web route marks as the current destination. */
export type SidebarRoutedNavKey =
  | 'plugins'
  | 'workflows'
  | 'feed'
  | 'shared-artifacts';

/** The Plugins row's destination: the Customize root. */
export const PLUGINS_NAV_HREF = '/portal/plugins/marketplace';
/** The Workflows row's destination: the Workflows root. */
export const WORKFLOWS_NAV_HREF = '/portal/plugins/pipelines';
/**
 * The web Workflows page (CAN-6341), the Workflows row's destination while
 * it is served.
 */
export const WORKFLOWS_PAGE_HREF = '/portal/workflows';
/** The web Artifacts page (CAN-8227), the Artifacts row's destination. */
export const ARTIFACTS_PAGE_HREF = '/portal/artifacts';

export interface SidebarNavActionOptions {
  /** Marks the row for the section the caller is rendering. `/chat` passes none. */
  readonly activeKey?: SidebarRoutedNavKey;
  /**
   * Serves the Feed row (`/portal/feed`): only while `canopy-ledger-enabled`
   * is on for the signed-in account. Guests never get it.
   */
  readonly ledgerFeed?: boolean;
  /**
   * Sends the Workflows row to the web Workflows page (`/portal/workflows`)
   * instead of Customize › Pipelines: only while the page is served for the
   * signed-in account (CAN-6341). Guests never get it.
   */
  readonly workflowsPage?: boolean;
  /**
   * Serves the Artifacts row (`/portal/artifacts`, CAN-8227): only while
   * `canopy-shared-artifacts` is on for the signed-in account. Guests never
   * get it.
   */
  readonly artifacts?: boolean;
  /**
   * Opens the pairing flow behind the rail's Remote Control row. `/chat`
   * opens its own connect dialog in place; every other route hands off to
   * `/chat?pair=1`, the same deep link the desktop's pairing modal uses.
   * Omit when pairing cannot be offered — a browser guest, an account whose
   * session route answers 401/403/404 (portal flag off, no Remote Control
   * entitlement), or a live paired desktop — and the row is not served.
   *
   * The row is a signpost to pairing, never a nudge pinned to the nav from
   * first paint: the sidebar connect and reconnect cards were removed for
   * exactly that (CAN-7433).
   */
  readonly onConnectDevice?: () => void;
  /**
   * Puts the phone drawer away before `onConnectDevice` runs, like every
   * other rail action: the dialog (or the hand-off) must not land over an
   * open drawer that is still there afterwards. Ignored without
   * `onConnectDevice`.
   */
  readonly closeDrawer?: () => void;
}

/**
 * Sidebar nav wiring for the one app-level `SidebarSurface`, keyed by the
 * canonical nav keys the desktop sidebar uses. Web serves five keys —
 * Plugins and Pipelines, both routes under `/portal/plugins/*`, the Feed at
 * `/portal/feed` while the Ledger flag is on, Artifacts at
 * `/portal/artifacts` while the shared artifacts flag is on, and Remote
 * Control, which opens pairing — as first-class rows. Keys that have no web
 * destination are not served, so the shared surface drops them from both the
 * main rail and `More`. Every key this host serves is a main-nav key, so the
 * host contributes nothing to `More`. At desktop width its trigger is not
 * rendered at all; below 1024px the shared surface folds main-nav rows past
 * the second into `More`, so the trigger can appear there.
 *
 * Plugins and Pipelines are always served, independently of Remote Control
 * entitlement. Unpaired users get a connect prompt; users without access get a
 * billing link. Their routes still apply the portal availability gate. Remote
 * Control is gated on `onConnectDevice` alone: pairing is an entitlement, not
 * a catalog feature.
 */
export function sidebarNavItemActions(
  options: SidebarNavActionOptions = {},
): NonNullable<SidebarSurfaceProps['navItemActions']> {
  const {
    activeKey,
    ledgerFeed = false,
    workflowsPage = false,
    artifacts = false,
    onConnectDevice,
    closeDrawer,
  } = options;
  const connectDevice =
    onConnectDevice && closeDrawer
      ? (): void => {
          closeDrawer();
          onConnectDevice();
        }
      : onConnectDevice;
  return {
    plugins: {
      href: PLUGINS_NAV_HREF,
      ...(activeKey === 'plugins' ? { active: true } : {}),
    },
    workflows: {
      href: workflowsPage ? WORKFLOWS_PAGE_HREF : WORKFLOWS_NAV_HREF,
      ...(activeKey === 'workflows' ? { active: true } : {}),
    },
    ...(ledgerFeed
      ? {
          feed: {
            href: '/portal/feed',
            ...(activeKey === 'feed' ? { active: true } : {}),
          },
        }
      : {}),
    ...(artifacts
      ? {
          'shared-artifacts': {
            href: ARTIFACTS_PAGE_HREF,
            ...(activeKey === 'shared-artifacts' ? { active: true } : {}),
          },
        }
      : {}),
    ...(connectDevice ? { 'remote-control': { onSelect: connectDevice } } : {}),
  };
}

type SidebarNavItemActions = NonNullable<SidebarSurfaceProps['navItemActions']>;

/**
 * Marks the row the route owns as current, from `chrome.activeNavKey`, and
 * gives it the route's `onReturnToRoot`: the current row returns its section
 * to the root (2026-10-22), as on desktop.
 */
export function routeSidebarNavItemActions(
  actions: SidebarNavItemActions | undefined,
  chrome: Pick<SidebarChrome, 'activeNavKey' | 'onReturnToRoot'>,
): SidebarNavItemActions | undefined {
  if (!actions) return undefined;
  const route = (
    key: SidebarRoutedNavKey,
  ): SidebarNavItemActions['plugins'] => {
    const action = actions[key];
    if (!action) return undefined;
    const active = chrome.activeNavKey === key;
    return {
      ...action,
      active,
      ...(active && chrome.onReturnToRoot
        ? { onReturnToRoot: chrome.onReturnToRoot }
        : {}),
    };
  };
  return {
    ...actions,
    plugins: route('plugins'),
    workflows: route('workflows'),
    feed: route('feed'),
    'shared-artifacts': route('shared-artifacts'),
  };
}

/**
 * Whether the baseline rail (every signed-in route but `/chat`) offers
 * pairing, decided from the polled browser session alone.
 *
 * Nothing is offered until the first fetch resolves (a row that pops in and
 * straight back out is the flicker the add-project tile also withholds while
 * its check runs), and nothing is offered once the session route has given
 * its terminal 401/403/404: `pairable` is true then too, because there is no
 * usable session, but the connect route answers 404 with the same gate, so
 * the row would lead to a code form that cannot succeed.
 *
 * Past those gates, `pairable` is "no usable session" — never paired, a
 * pairing that never completed, or an ended link. A paired desktop that is no
 * longer live is the other state re-pairing fixes; `/chat` offers it there too
 * (its direct notice and its own row), so the row must not vanish the moment
 * the user leaves `/chat`. That case reads the debounced `visibleStatus`, not
 * the raw poll, and only `inactive` qualifies: a link that merely reports
 * `reconnecting` is coming back on its own, and re-pairing does not help it.
 */
export function remoteControlPairingOffered(session: {
  readonly loading: boolean;
  readonly remoteControlAvailable: boolean;
  readonly sessionId: string | null;
  readonly pairable: boolean;
  readonly visibleStatus: RemoteControlConnectionStatus;
}): boolean {
  if (session.loading || !session.remoteControlAvailable) return false;
  if (session.pairable) return true;
  return session.sessionId !== null && session.visibleStatus === 'inactive';
}
