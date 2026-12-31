'use client';

import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import { chatTabLabel } from '@canopy/protocol';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useGuestGate } from '@/components/guest-gate';
import { isChatRoutePathname, parseChatRoutePathname } from '@/lib/chat-route';
import { cloudChatLocalId } from '@/lib/cloud-client/cloud-snapshot';
import {
  SidebarGuestProjectsCard,
  sidebarContextSwitcherAvailable,
  type ContextActivitySource,
  type SidebarChatSearchResult,
  type SidebarChatSearchWorktreeChat,
  type SidebarSelection,
  type SidebarSurfaceProps,
} from '@canopy/ui-app';
import {
  CLOUD_PROJECTS_OFFLINE_LABEL,
  SidebarOfflineRow,
} from '@canopy/ui-app/sidebar';
import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import type { AccountMenuUser } from '@/components/account-menu-items';
import type { BillingChrome } from '@/lib/billing/billing-chrome';
import { useBrandOptional } from '@/components/brand-provider';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import { SidebarBrandRow } from '@/components/remote-control/SidebarBrandRow';
import { SidebarAccountMenu } from '@/components/chat/SidebarAccountMenu';
import { WebSidebarContextSwitcher } from './WebSidebarContextSwitcher';
import {
  RemoteControlBrowserSessionProvider,
  useRemoteControlBrowserSession,
  NO_REMOTE_CONTROL_SESSION,
} from '@/components/remote-control/use-remote-control-browser-session';
import { deriveRemoteControlPluginsProjectId } from '@/components/remote-control/plugins/remote-control-plugins-target';
import { useCloudSidebarState } from '@/components/remote-control/use-cloud-sidebar-state';
import {
  admitRemoteControlLeg,
  isRemoteControlLegLive,
  mergeChatShellStates,
  type RemoteControlLeg,
} from '@/components/chat/chat-shell-state';
import {
  emptyRemoteControlShellState,
  type RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import {
  DEFAULT_COWORK_WORKSPACE_ID,
  DEFAULT_COWORK_WORKSPACE_NAME,
} from '@canopy/protocol/ui-labels';
import {
  readPersistedRemoteControlTarget,
  writePersistedRemoteControlTarget,
} from '@/components/remote-control/remote-control-selection-persistence';
import {
  botOpenIntent,
  landsOnChosenTarget,
  peekRemoteControlOpenIntent,
  writeRemoteControlOpenIntent,
  type RemoteControlOpenIntent,
} from '@/components/remote-control/remote-control-open-intent';
import type { SidebarBotsHandOff } from './baseline-bots-section';
import { createWebSidebarNavLayoutStore } from './web-sidebar-nav-layout';
import { resolveRailTreatment } from '@/components/remote-control/shell-rail';
import {
  remoteControlPairingOffered,
  sidebarNavItemActions,
  WORKFLOWS_PAGE_HREF,
  type SidebarRoutedNavKey,
} from '@/components/remote-control/sidebar-nav-actions';
import { useLedgerFeedNavEnabled } from '@/components/ledger/ledger-feed-nav';
import { useArtifactsNavEnabled } from '@/components/share/artifacts/artifacts-nav';
import { useWorkflowsPageNavEnabled } from '@/components/workflows/workflows-nav';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { preloadRemoteControlSlateEditor } from '@/components/remote-control/chat/remote-control-slate-editor-preload';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import {
  useFirstScreen,
  useHydrating,
} from '@/components/first-screen/first-screen';
import { resolveRestoredRemoteControlTarget } from '@/components/remote-control/remote-control-targets';
import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';
import { firstScreenSelectionTarget } from '@/lib/first-screen/first-screen-selection';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';
import { OrgProjectCatalogProvider } from '../org-project-catalog-context';
import { Button } from '@canopy/ui-shared/components';
import { AppDirectComputerProvider } from '@/components/chat/app-direct-computer-provider';
import { DirectRemoteControlProvider } from '@/components/chat/direct-remote-control-provider';
import { navigateToChatRoute } from './chat-shell-navigation';
import { guestSignInHref } from './guest-sign-in';
import {
  SidebarNavigateHrefContext,
  SidebarNavLayoutContext,
  SidebarSectionsContext,
  SidebarStoreContext,
} from './sidebar-context';
import {
  createWebSidebarSectionsStore,
  restoreWebSidebarSections,
} from './web-sidebar-sections';
import { SidebarFrame } from './SidebarFrame';
import {
  handOffSidebarSelection,
  persistSidebarSearchHandoff,
} from './sidebar-search-handoff';
import {
  createSidebarStore,
  type SidebarChrome,
  type SidebarStore,
  type SidebarValueInput,
} from './sidebar-store';

export interface SidebarDataProviderProps {
  readonly children: ReactNode;
  readonly account?: AccountMenuUser;
  readonly billing?: BillingChrome | null;
  readonly canopyOrgProjectsEnabled?: boolean;
  readonly organizations?: readonly WorkspaceContextOrganization[];
  readonly cloudEnabled?: boolean;
  readonly directRemoteControlAvailable?: boolean;
  readonly directRemoteControlAccountKey?: string;
}

const INITIAL_VALUE: SidebarValueInput = {
  snapshot: null,
  contentState: 'loading',
  selection: null,
  policy: {
    kind: 'navigation-only',
    reason: 'no-session',
    capabilities: WEB_CAPABILITIES,
  },
  chatSearchHydrating: false,
  worktreeChats: [],
  onChatSearchSelect: (): void => {},
  surfaceProps: { onSelect: (): void => {} },
};

export function SidebarContextOnlyProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const [store] = useState<SidebarStore>(() =>
    createSidebarStore(INITIAL_VALUE),
  );
  return (
    <SidebarStoreContext.Provider value={store}>
      {children}
    </SidebarStoreContext.Provider>
  );
}

function GuestContextSwitcher(): JSX.Element {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const gate = useGuestGate();
  return (
    <WebSidebarContextSwitcher
      authenticated={false}
      organizations={GUEST_ORGANIZATIONS}
      creditsVisible={false}
      accountKey={GUEST_ACCOUNT_KEY}
      onSignIn={(): void => {
        gate.persistDraftForSignIn();
        window.location.assign(
          guestSignInHref(pathname, search ? `?${search}` : ''),
        );
      }}
    />
  );
}

function GuestSidebarFooter(): JSX.Element {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const gate = useGuestGate();
  return (
    <div className="flex items-center justify-end gap-2 px-3 py-2">
      <Button
        href={guestSignInHref(pathname, search ? `?${search}` : '')}
        onClick={gate.persistDraftForSignIn}
        onAuxClick={(event): void => {
          if (event.button === 1) gate.persistDraftForSignIn();
        }}
        data-testid="sidebar-account-sign-in"
        variant="ghost"
        size="sm"
      >
        Log in
      </Button>
    </div>
  );
}

function GuestProjectsCard(): JSX.Element {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const gate = useGuestGate();
  return (
    <SidebarGuestProjectsCard
      signInHref={guestSignInHref(pathname, search ? `?${search}` : '')}
      onActivate={gate.persistDraftForSignIn}
    />
  );
}

const GUEST_POLICY: SidebarValueInput['policy'] = {
  kind: 'navigation-only',
  reason: 'no-session',
  capabilities: WEB_CAPABILITIES,
};

const NO_ACTIVITY_SOURCES: readonly ContextActivitySource[] = [];

const GUEST_SNAPSHOT: RemoteControlSessionShellState = {
  ...emptyRemoteControlShellState('active'),
  workspaces: [
    {
      localId: DEFAULT_COWORK_WORKSPACE_ID,
      name: DEFAULT_COWORK_WORKSPACE_NAME,
      type: 'cowork',
      layout: 'flat',
      itemSortMode: 'last-updated',
      order: 0,
    },
  ],
};

function ignore(): void {}

const GUEST_ORGANIZATIONS: readonly WorkspaceContextOrganization[] = [];
const GUEST_ACCOUNT_KEY = 'guest';

export function GuestSidebarProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const pathname = usePathname();
  const router = useRouter();
  const brand = useBrandOptional();
  const [store] = useState<SidebarStore>(() =>
    createSidebarStore(INITIAL_VALUE),
  );
  const [sections] = useState(() =>
    createWebSidebarSectionsStore(GUEST_ACCOUNT_KEY),
  );
  useLayoutEffect(() => {
    restoreWebSidebarSections(sections, GUEST_ACCOUNT_KEY);
  }, [sections]);
  const { closeDrawer } = store;

  const handleCreateTask = useCallback((): void => {
    closeDrawer();
    navigateToChatRoute(router, CHAT_PAGE);
  }, [closeDrawer, router]);

  const { switcherEnabled } = useWorkspaceContextOrganizations();
  const value = useMemo(
    (): SidebarValueInput => ({
      snapshot: GUEST_SNAPSHOT,
      activitySources: NO_ACTIVITY_SOURCES,
      contentState: 'ready',
      selection: null,
      policy: GUEST_POLICY,
      chatSearchHydrating: false,
      worktreeChats: [],
      onChatSearchSelect: ignore,
      surfaceProps: {
        onSelect: ignore,
        onCreateTask: handleCreateTask,
        onCreateChatsSectionChat: handleCreateTask,
        navItemActions: sidebarNavItemActions({ closeDrawer }),
        headerSlot: brand ? <SidebarBrandRow brand={brand} /> : undefined,
        contextRowSlot: sidebarContextSwitcherAvailable({
          orgProjectsEnabled: switcherEnabled,
        }) ? (
          <Suspense fallback={null}>
            <GuestContextSwitcher />
          </Suspense>
        ) : undefined,
        emptyProjectsSlot: (
          <Suspense fallback={null}>
            <GuestProjectsCard />
          </Suspense>
        ),
        footer: (
          <Suspense fallback={null}>
            <GuestSidebarFooter />
          </Suspense>
        ),
      },
    }),
    [brand, closeDrawer, handleCreateTask, switcherEnabled],
  );
  const chrome = useMemo(
    (): SidebarChrome => ({
      railHidden: false,
      railOverride: null,
      ownsMobileTopBar: false,
      contentContainment: isChatRoutePathname(pathname) ? 'none' : 'size',
      settingsNav: null,
      activeNavKey: pluginsActiveNavKey(pathname),
    }),
    [pathname],
  );
  useLayoutEffect(() => {
    store.publishBaseline(value);
  }, [store, value]);
  useLayoutEffect(() => {
    store.setDefaultChrome(chrome);
  }, [store, chrome]);

  return (
    <SidebarStoreContext.Provider value={store}>
      <SidebarSectionsContext.Provider value={sections}>
        <RemoteControlBrowserSessionProvider value={NO_REMOTE_CONTROL_SESSION}>
          <SidebarFrame>{children}</SidebarFrame>
        </RemoteControlBrowserSessionProvider>
      </SidebarSectionsContext.Provider>
    </SidebarStoreContext.Provider>
  );
}

function isPluginsPath(pathname: string | null): boolean {
  return Boolean(
    pathname &&
    (pathname === '/portal/plugins' || pathname.startsWith('/portal/plugins/')),
  );
}

function isWorkflowsPagePath(pathname: string | null): boolean {
  return Boolean(
    pathname &&
    (pathname === WORKFLOWS_PAGE_HREF ||
      pathname.startsWith(`${WORKFLOWS_PAGE_HREF}/`)),
  );
}

function pluginsActiveNavKey(
  pathname: string | null,
): SidebarRoutedNavKey | undefined {
  if (pathname === '/portal/feed') return 'feed';
  if (isWorkflowsPagePath(pathname)) return 'workflows';
  if (!isPluginsPath(pathname)) return undefined;
  return pathname?.startsWith('/portal/plugins/pipelines')
    ? 'workflows'
    : 'plugins';
}

function defaultChromeFor(pathname: string | null): SidebarChrome {
  const treatment = resolveRailTreatment(pathname);
  const chatRoute = isChatRoutePathname(pathname);
  return {
    railHidden: treatment === 'hidden',
    railOverride: null,
    ownsMobileTopBar: chatRoute,
    contentContainment: chatRoute ? 'none' : 'size',
    settingsNav: null,
    activeNavKey:
      treatment === 'main' ? pluginsActiveNavKey(pathname) : undefined,
  };
}

function chatRouteSelection(
  pathname: string | null,
  snapshot: RemoteControlSessionShellState,
  restored: RemoteControlSidebarTarget | null,
): SidebarSelection {
  const route = parseChatRoutePathname(pathname);
  if (route === null) return null;
  if (route.kind === 'chat') {
    const summary = snapshot.chatSummaries.find(
      (chat) => chat.chatId === cloudChatLocalId(route.chatId),
    );
    return summary?.workspaceLocalId && summary.worktreeLocalId
      ? {
          kind: 'worktree',
          workspaceLocalId: summary.workspaceLocalId,
          worktreeLocalId: summary.worktreeLocalId,
        }
      : null;
  }
  const target = resolveRestoredRemoteControlTarget(snapshot, restored);
  return target.kind === 'empty' ? null : target;
}

function baselineSelection(
  pathname: string | null,
  snapshot: RemoteControlSessionShellState | null,
  restored: RemoteControlSidebarTarget | null,
): SidebarSelection {
  if (snapshot !== null && isChatRoutePathname(pathname)) {
    return chatRouteSelection(pathname, snapshot, restored);
  }
  if (!isPluginsPath(pathname) || snapshot === null) return null;
  const projectId = deriveRemoteControlPluginsProjectId(
    restored,
    snapshot.workspaces.filter((workspace) => workspace.backend !== 'cloud'),
  );
  return projectId === null
    ? null
    : { kind: 'workspace', workspaceLocalId: projectId };
}

function chatRouteOpensNewTask(
  pathname: string | null,
  cloudEnabled: boolean,
  archivedView: boolean,
  hydrating: boolean,
): boolean {
  if (!cloudEnabled || archivedView) return false;
  if (parseChatRoutePathname(pathname)?.kind !== 'new-task') return false;
  return (
    hydrating ||
    !landsOnChosenTarget(peekRemoteControlOpenIntent(CHAT_SHELL_SESSION_ID))
  );
}

function contentState(
  snapshot: RemoteControlSessionShellState | null,
  anyLegPending: boolean,
  cloudOffline: boolean,
): SidebarSurfaceProps['contentState'] {
  if (cloudOffline) return 'ready';
  if (snapshot === null) return anyLegPending ? 'loading' : 'empty';
  return snapshot.workspaces.length > 0 ||
    snapshot.standaloneChats.some((chat) => chat.archived !== true)
    ? 'ready'
    : 'empty';
}

const CHAT_CLAIM_GRACE_MS = 4_000;

function useAwaitingChatClaim(expectingClaim: boolean): boolean {
  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    if (!expectingClaim) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setOverdue(false);
      return undefined;
    }
    const timer = window.setTimeout(
      () => setOverdue(true),
      CHAT_CLAIM_GRACE_MS,
    );
    return (): void => window.clearTimeout(timer);
  }, [expectingClaim]);
  return expectingClaim && !overdue;
}

export function SidebarDataProvider({
  children,
  account,
  billing = null,
  canopyOrgProjectsEnabled,
  organizations,
  cloudEnabled = false,
  directRemoteControlAvailable = false,
  directRemoteControlAccountKey,
}: SidebarDataProviderProps): JSX.Element {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const brand = useBrandOptional();
  const workspaceContextOrganizations = useWorkspaceContextOrganizations();
  const [store] = useState<SidebarStore>(() =>
    createSidebarStore(INITIAL_VALUE, defaultChromeFor(pathname)),
  );
  const sectionsAccountKey =
    account?.accountKey ?? account?.email ?? GUEST_ACCOUNT_KEY;
  const sections = useMemo(
    () => createWebSidebarSectionsStore(sectionsAccountKey),
    [sectionsAccountKey],
  );
  useLayoutEffect(() => {
    restoreWebSidebarSections(sections, sectionsAccountKey);
  }, [sections, sectionsAccountKey]);
  const navLayout = useMemo(
    () => createWebSidebarNavLayoutStore(sectionsAccountKey),
    [sectionsAccountKey],
  );
  useLayoutEffect(() => {
    navLayout.restore();
  }, [navLayout]);
  const tier = useSyncExternalStore(
    store.subscribeClaim,
    store.getTier,
    store.getTier,
  );

  const releaseSeed = useSyncExternalStore(
    store.subscribeClaim,
    store.getReleaseSeed,
    store.getReleaseSeed,
  );

  const session = useRemoteControlBrowserSession();
  const awaitingChatClaim = useAwaitingChatClaim(
    (cloudEnabled || directRemoteControlAvailable) &&
      tier === 'baseline' &&
      isChatRoutePathname(pathname),
  );
  const baselineMode =
    tier === 'live' || awaitingChatClaim ? 'standby' : 'active';
  const hydrating = useHydrating();
  const contextOrganizations =
    organizations ?? workspaceContextOrganizations.organizations;
  const cloud = useCloudSidebarState(cloudEnabled ? baselineMode : 'off', {
    refreshKey: contextOrganizations
      .map((organization) => organization.id)
      .sort()
      .join(),
    seed: releaseSeed,
  });
  const remoteLeg = useMemo(
    (): RemoteControlLeg => ({
      linkStatus: session.connectionStatus,
      shellState: null,
    }),
    [session.connectionStatus],
  );
  const snapshot = useMemo(
    (): RemoteControlSessionShellState | null =>
      cloud.state === null && admitRemoteControlLeg(remoteLeg) === null
        ? null
        : mergeChatShellStates(cloud.state, remoteLeg),
    [cloud.state, remoteLeg],
  );
  const activitySources = useMemo((): readonly ContextActivitySource[] => {
    const sources: ContextActivitySource[] = [];
    if (cloud.state !== null && !cloud.degraded) sources.push('cloud');
    if (admitRemoteControlLeg(remoteLeg) !== null)
      sources.push('remote-control');
    return sources;
  }, [cloud.state, cloud.degraded, remoteLeg]);
  const firstScreen = useFirstScreen();
  const selection = useMemo((): SidebarSelection => {
    const served = hydrating ? firstScreen?.selection : undefined;
    return baselineSelection(
      pathname,
      snapshot,
      served !== undefined
        ? firstScreenSelectionTarget(served)
        : readPersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID),
    );
  }, [pathname, snapshot, hydrating, firstScreen]);
  const createTaskOffered =
    !isChatRoutePathname(pathname) ||
    (snapshot?.workspaces.some((workspace) => workspace.sharedFrom !== true) ??
      false);
  const createTaskActive = chatRouteOpensNewTask(
    pathname,
    cloudEnabled,
    searchParams?.get('view') === 'archived',
    hydrating,
  );
  const searchWorktreeChats = useMemo(
    (): readonly SidebarChatSearchWorktreeChat[] =>
      (snapshot?.chatSummaries ?? []).flatMap((summary) =>
        summary.scope === 'worktree'
          ? [
              {
                chatId: summary.chatId,
                title: chatTabLabel(summary),
                workspaceLocalId: summary.workspaceLocalId,
                worktreeLocalId: summary.worktreeLocalId,
                order: summary.order,
                createdAt: summary.createdAt,
              },
            ]
          : [],
      ),
    [snapshot],
  );

  const handOff = useCallback(
    (intent: RemoteControlOpenIntent): void => {
      store.closeDrawer();
      preloadRemoteControlSlateEditor();
      writeRemoteControlOpenIntent(CHAT_SHELL_SESSION_ID, intent);
      router.push(CHAT_PAGE);
    },
    [router, store],
  );
  const botsHandOff = useMemo(
    (): SidebarBotsHandOff => ({
      openAppAdvisor: (): void => handOff('app-advisor'),
      openBot: (botId: string): void => handOff(botOpenIntent(botId)),
      openBotsList: (): void => handOff('bots-list'),
    }),
    [handOff],
  );
  const handleSelect = useCallback(
    (next: SidebarSelection): void => {
      if (!next) return;
      store.closeDrawer();
      preloadRemoteControlSlateEditor();
      router.push(handOffSidebarSelection(next, snapshot));
    },
    [router, store, snapshot],
  );
  const handleSearchSelect = useCallback(
    (result: SidebarChatSearchResult): void => {
      store.closeDrawer();
      preloadRemoteControlSlateEditor();
      router.push(persistSidebarSearchHandoff(result));
    },
    [router, store],
  );
  const startChatInWorkspace = useCallback(
    (workspaceLocalId: string): undefined => {
      store.closeDrawer();
      writePersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID, {
        kind: 'workspace',
        workspaceLocalId,
      });
      writeRemoteControlOpenIntent(CHAT_SHELL_SESSION_ID, 'new-task');
      preloadRemoteControlSlateEditor();
      router.push(CHAT_PAGE);
      return undefined;
    },
    [router, store],
  );
  const pairingOffered =
    remoteControlPairingOffered(session) || directRemoteControlAvailable;
  const ledgerFeedEnabled = useLedgerFeedNavEnabled();
  const workflowsPageEnabled = useWorkflowsPageNavEnabled();
  const artifactsNavEnabled = useArtifactsNavEnabled();
  const connectDevice = useCallback((): void => {
    router.push(`${CHAT_PAGE}?pair=1`);
  }, [router]);

  const contextSwitcherAvailable = sidebarContextSwitcherAvailable({
    orgProjectsEnabled:
      canopyOrgProjectsEnabled ?? workspaceContextOrganizations.enabled,
  });
  const cloudOffline = cloudEnabled && cloud.degraded;
  const anyLegPending =
    (cloudEnabled && cloud.state === null && !cloud.degraded) ||
    session.loading ||
    (session.shellEligible && isRemoteControlLegLive(session.connectionStatus));
  const baselineValue = useMemo(
    (): SidebarValueInput => ({
      snapshot,
      activitySources,
      contentState: contentState(snapshot, anyLegPending, cloudOffline),
      selection,
      policy: {
        kind: 'navigation-only',
        reason: 'no-session',
        capabilities: WEB_CAPABILITIES,
        affordances: { onCreateWorktree: startChatInWorkspace },
      },
      chatSearchHydrating: false,
      botsHandOff,
      worktreeChats: searchWorktreeChats,
      onChatSearchSelect: handleSearchSelect,
      surfaceProps: {
        onSelect: handleSelect,
        ...(createTaskOffered
          ? { onCreateTask: (): void => handOff('new-task') }
          : {}),
        createTaskActive,
        onOpenAppAdvisor: (): void => handOff('app-advisor'),
        navItemActions: sidebarNavItemActions({
          ledgerFeed: ledgerFeedEnabled,
          workflowsPage: workflowsPageEnabled,
          artifacts: artifactsNavEnabled,
          onConnectDevice: pairingOffered ? connectDevice : undefined,
          closeDrawer: store.closeDrawer,
        }),
        headerSlot: brand ? <SidebarBrandRow brand={brand} /> : undefined,
        additionalRows: cloudOffline ? (
          <SidebarOfflineRow
            label={CLOUD_PROJECTS_OFFLINE_LABEL}
            onReconnect={cloud.retry}
            data-testid="sidebar-cloud-projects-offline"
            reconnectTestId="sidebar-cloud-projects-reconnect"
          />
        ) : undefined,
        projectsUnavailable: cloudOffline,
        contextRowSlot:
          account && contextSwitcherAvailable ? (
            <WebSidebarContextSwitcher
              organizations={contextOrganizations}
              creditsVisible={billing != null}
              accountKey={account.accountKey ?? account.email}
            />
          ) : undefined,
        footer: account ? (
          <SidebarAccountMenu user={account} billing={billing} />
        ) : undefined,
      },
    }),
    [
      account,
      activitySources,
      anyLegPending,
      billing,
      cloud.retry,
      cloudOffline,
      botsHandOff,
      brand,
      connectDevice,
      contextOrganizations,
      contextSwitcherAvailable,
      createTaskActive,
      createTaskOffered,
      handOff,
      handleSearchSelect,
      handleSelect,
      ledgerFeedEnabled,
      pairingOffered,
      workflowsPageEnabled,
      artifactsNavEnabled,
      searchWorktreeChats,
      selection,
      snapshot,
      startChatInWorkspace,
      store.closeDrawer,
    ],
  );
  const defaultChrome = useMemo(
    (): SidebarChrome => defaultChromeFor(pathname),
    [pathname],
  );

  const navigateHref = useCallback(
    (href: string): void => {
      store.closeDrawer();
      router.push(href);
    },
    [router, store],
  );

  store.seedBaseline(baselineValue);
  useLayoutEffect(() => {
    store.publishBaseline(baselineValue);
  }, [store, baselineValue]);
  useLayoutEffect(() => {
    store.setDefaultChrome(defaultChrome);
  }, [store, defaultChrome]);

  return (
    <SidebarStoreContext.Provider value={store}>
      <SidebarSectionsContext.Provider value={sections}>
        <SidebarNavLayoutContext.Provider value={navLayout}>
          <SidebarNavigateHrefContext.Provider value={navigateHref}>
            <RemoteControlBrowserSessionProvider value={session}>
              <OrgProjectCatalogProvider
                accountIdentity={
                  account?.accountKey === undefined
                    ? null
                    : JSON.stringify([
                        account.accountKey,
                        account.authGeneration ?? null,
                      ])
                }
              >
                <DirectRemoteControlProvider
                  enabled={directRemoteControlAvailable}
                  accountKey={directRemoteControlAccountKey}
                  authGeneration={account?.authGeneration}
                >
                  <AppDirectComputerProvider billingOn={billing !== null}>
                    <SidebarFrame>{children}</SidebarFrame>
                  </AppDirectComputerProvider>
                </DirectRemoteControlProvider>
              </OrgProjectCatalogProvider>
            </RemoteControlBrowserSessionProvider>
          </SidebarNavigateHrefContext.Provider>
        </SidebarNavLayoutContext.Provider>
      </SidebarSectionsContext.Provider>
    </SidebarStoreContext.Provider>
  );
}
