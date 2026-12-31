'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import type { SidebarSelection } from '@canopy/ui-app';
import {
  useSidebarChrome,
  useSidebarSnapshot,
} from '@/components/remote-control/sidebar/use-sidebar-live-source';
import { readPersistedRemoteControlTarget } from '@/components/remote-control/remote-control-selection-persistence';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import { ToastHost } from '@/components/remote-control/notifications/ToastHost';
import { RemoteControlToastProvider } from '@/components/remote-control/notifications/remote-control-toast-context';
import { createToastStore } from '@/components/remote-control/notifications/toast-store';

import {
  PLUGINS_NAV_HREF,
  WORKFLOWS_NAV_HREF,
} from '@/components/remote-control/sidebar-nav-actions';
import {
  createSidebarSectionRootRegistry,
  returnSidebarSectionToRoot,
  scrollSectionToTop,
} from '@canopy/ui-app/sidebar';
import { PluginsSectionRootContext } from './plugins-section-root';
import { deriveRemoteControlPluginsProjectId } from './remote-control-plugins-target';
import {
  PIPELINES_DISCOVER_VIEW,
  PIPELINES_VIEW_PARAM,
} from '@/lib/marketplace/marketplace-params';
import { InstalledStatusSnapshotProvider } from './installed-status-snapshot';
import {
  CustomizeDiscoveryProvider,
  useResetCustomizeDiscovery,
} from '@canopy/ui-app/customize-discovery';

const PLUGINS_CHROME_SCOPE = { path: '/portal/plugins', descendants: true };

export function usePluginsOverviewState(): RemoteControlSessionShellState | null {
  return useSidebarSnapshot();
}

export interface PluginsShellProps {
  readonly children: ReactNode;
  readonly guest?: boolean;
}

export function PluginsShell({
  children,
  guest = false,
}: PluginsShellProps): JSX.Element {
  return (
    <CustomizeDiscoveryProvider storesSharedSeen={!guest}>
      <PluginsShellFrame>{children}</PluginsShellFrame>
    </CustomizeDiscoveryProvider>
  );
}

function PluginsShellFrame({
  children,
}: Pick<PluginsShellProps, 'children'>): JSX.Element {
  const pathname = usePathname();
  const discover =
    useSearchParams().get(PIPELINES_VIEW_PARAM) === PIPELINES_DISCOVER_VIEW;
  const activeNavKey = useMemo(
    (): 'plugins' | 'workflows' =>
      pathname?.startsWith('/portal/plugins/pipelines') && !discover
        ? 'workflows'
        : 'plugins',
    [pathname, discover],
  );
  const [rootRequest, setRootRequest] = useState(0);
  const [sectionRoot] = useState(createSidebarSectionRootRegistry);
  const sectionRef = useRef<HTMLDivElement>(null);
  const resetDiscovery = useResetCustomizeDiscovery();
  const onReturnToRoot = useCallback(
    (attention: boolean): void => {
      if (attention) {
        resetDiscovery();
        scrollSectionToTop(sectionRef.current);
        setRootRequest((request) => request + 1);
        return;
      }
      const root =
        activeNavKey === 'workflows' ? WORKFLOWS_NAV_HREF : PLUGINS_NAV_HREF;
      if (pathname?.replace(/\/+$/, '') !== root) return;
      const section = sectionRoot.current();
      returnSidebarSectionToRoot({
        section: section && {
          atRoot: section.atRoot,
          resetInPlace: (): void => {
            section.resetInPlace();
            scrollSectionToTop(sectionRef.current);
          },
        },
        enterRoot: (): void => setRootRequest((request) => request + 1),
      });
    },
    [activeNavKey, pathname, resetDiscovery, sectionRoot],
  );
  const chrome = useMemo(
    () => ({ activeNavKey, onReturnToRoot }),
    [activeNavKey, onReturnToRoot],
  );
  useSidebarChrome(chrome, PLUGINS_CHROME_SCOPE);
  const [toastStore] = useState(createToastStore);
  useEffect((): (() => void) => (): void => toastStore.reset(), [toastStore]);
  return (
    <RemoteControlToastProvider store={toastStore}>
      <PluginsSectionRootContext.Provider value={sectionRoot}>
        <div key={rootRequest} ref={sectionRef} className="contents">
          <InstalledStatusSnapshotProvider>
            {children}
          </InstalledStatusSnapshotProvider>
        </div>
      </PluginsSectionRootContext.Provider>
      <ToastHost store={toastStore} />
    </RemoteControlToastProvider>
  );
}

export function deriveSidebarSelection(
  state: RemoteControlSessionShellState | null,
): SidebarSelection {
  if (state === null) return null;
  const projectId = deriveRemoteControlPluginsProjectId(
    readPersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID),
    state.workspaces.filter((workspace) => workspace.backend !== 'cloud'),
  );
  return projectId === null
    ? null
    : { kind: 'workspace', workspaceLocalId: projectId };
}
