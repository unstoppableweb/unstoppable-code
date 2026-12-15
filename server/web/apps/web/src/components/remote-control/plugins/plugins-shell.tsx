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

/**
 * The paired desktop's overview rows, as projected by the shared app chrome.
 * The plugins pages scope their browse commands to a desktop workspace, so
 * they read the desktop half rather than the merged rail rows.
 */
export function usePluginsOverviewState(): RemoteControlSessionShellState | null {
  return useSidebarSnapshot();
}

/**
 * Frame for every `/portal/plugins/*` route.
 *
 * Since the app collapsed onto one signed-in chrome this publishes only the
 * route-specific active nav row. `SidebarDataProvider` owns the rail, polling,
 * cloud/desktop projection, scrolling content region, and `/chat` handoff.
 *
 * The section used to render desktop rows only, and to hide the rail entirely
 * whenever the browser had no shell-eligible desktop session. Both are gone
 * with the shared shell: the rail now also carries the viewer's cloud
 * workspaces, so it is never the empty column that gating existed to avoid.
 *
 * It also owns the section's notification stack: share dialogs close on
 * success and confirm through a toast, so every route here gets one store
 * (kept across navigation between the section's routes) and its `ToastHost`.
 * It holds Customize's status-filter membership the same way, so an entry
 * detail route and Back keep filtered rows in place (CAN-4838).
 */
export interface PluginsShellProps {
  readonly children: ReactNode;
  /**
   * The visitor is a guest (CAN-2989). A guest has no shares, and the
   * Shared with me seen marker belongs to the account that later signs in
   * on this browser, so a guest never writes it (CAN-9812).
   */
  readonly guest?: boolean;
}

export function PluginsShell({
  children,
  guest = false,
}: PluginsShellProps): JSX.Element {
  return (
    // Customize's filters live here, so they last across the section's tab
    // routes (CAN-6809).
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
  // Which shared nav row is the current destination. The whole frame lives
  // under /portal/plugins/*; the Pipelines home and its detail routes mark
  // Workflows, everything else in the section (including Marketplace's
  // Pipelines discovery) marks Plugins.
  const activeNavKey = useMemo(
    (): 'plugins' | 'workflows' =>
      pathname?.startsWith('/portal/plugins/pipelines') && !discover
        ? 'workflows'
        : 'plugins',
    [pathname, discover],
  );
  // The current row's click (2026-10-22): off the section's root its href
  // gets there. On the root route a page showing its root resets its tab and
  // scroll in place (QA, 2026-10-23); with a category open, or a page that
  // reports nothing, the section mounts fresh, as desktop's does.
  const [rootRequest, setRootRequest] = useState(0);
  const [sectionRoot] = useState(createSidebarSectionRootRegistry);
  const sectionRef = useRef<HTMLDivElement>(null);
  const resetDiscovery = useResetCustomizeDiscovery();
  const onReturnToRoot = useCallback(
    (attention: boolean): void => {
      if (attention) {
        // While Customize's dot shows, its root opens at the Recommended
        // section, which nothing left on may hide (CAN-9875). A fresh mount
        // also drops a typed search still on its way to the URL.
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
  // Leaving the section clears every timer, so nothing fires into a store
  // that no longer renders.
  useEffect((): (() => void) => (): void => toastStore.reset(), [toastStore]);
  return (
    <RemoteControlToastProvider store={toastStore}>
      <PluginsSectionRootContext.Provider value={sectionRoot}>
        {/* Box-less, so the pages lay out as before; it anchors the scroll
            reset to the frame's content scroller around them. */}
        <div key={rootRequest} ref={sectionRef} className="contents">
          <InstalledStatusSnapshotProvider>
            {children}
          </InstalledStatusSnapshotProvider>
        </div>
      </PluginsSectionRootContext.Provider>
      {/* Fixed-position, so it stays visible over every page and dialog. */}
      <ToastHost store={toastStore} />
    </RemoteControlToastProvider>
  );
}

/**
 * Sidebar highlight for the plugins section: the workspace its browse commands
 * are scoped to, and nothing else.
 *
 * The invariant this protects — the highlighted row and the scoped `projectId`
 * can never disagree — is now enforced BY CONSTRUCTION rather than by two
 * parallel derivations. `deriveRemoteControlPluginsProjectId` is the same function the
 * tabs use to pick their scope, so there is exactly one answer to reflect.
 *
 * It resolves to a WORKSPACE row even when the persisted `/chat` target names a
 * worktree or a standalone chat: the pages behind this rail browse a workspace,
 * so highlighting the chat row the user last opened claimed a scope that does
 * not exist.
 *
 * The scope considers DESKTOP workspaces only. The rail also renders the
 * viewer's cloud workspaces, but the pages behind it browse a paired desktop —
 * scoping them to a cloud workspace would highlight a row whose plugins can
 * never load. Cloud rows carry `backend: 'cloud'`; the desktop half is either
 * `'remote-control'` or unstamped (a desktop-only state, as in tests).
 *
 * Exported for tests.
 */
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
