import type { SidebarSurfaceProps } from '@canopy/ui-app';
import type { SidebarChrome } from './sidebar/sidebar-store';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';

export type SidebarRoutedNavKey =
  | 'plugins'
  | 'workflows'
  | 'feed'
  | 'shared-artifacts';

export const PLUGINS_NAV_HREF = '/portal/plugins/marketplace';
export const WORKFLOWS_NAV_HREF = '/portal/plugins/pipelines';
export const WORKFLOWS_PAGE_HREF = '/portal/workflows';
export const ARTIFACTS_PAGE_HREF = '/portal/artifacts';

export interface SidebarNavActionOptions {
  readonly activeKey?: SidebarRoutedNavKey;
  readonly ledgerFeed?: boolean;
  readonly workflowsPage?: boolean;
  readonly artifacts?: boolean;
  readonly onConnectDevice?: () => void;
  readonly closeDrawer?: () => void;
}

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
