'use client';

// ---------------------------------------------------------------------------
// THE sidebar mount.
//
// `apps/web` used to mount `SidebarSurface` from two hosts: `RemoteControlShell` for
// `/chat`, and `AppSidebarShell` for every other protected route. They shared
// the component and nothing else — separate data legs, separate frames,
// separate testids — and that is a drift generator, not an implementation
// detail. It produced a liveness gate on one route and not the other (dead
// Remote Control rows everywhere but `/chat`), Search on one route and not the
// other, and E2E coverage of the rail that only existed for one of the two.
//
// This component is the single mount both hosts now route through. The rule is
// enforced by `no-restricted-imports` in `apps/web/eslint.config.mjs`, exempted
// here. It does not see `import()` or re-exports, so don't route around it.
//
// What belongs here: anything that must be identical on every route — the
// presentation profile, the testids, the policy translation. What stays with
// the host: the rows themselves, the selection, and the chrome slots.
// ---------------------------------------------------------------------------

import { usePathname } from 'next/navigation';
import { isChatRoutePathname } from '@/lib/chat-route';
import {
  useCallback,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { DEFAULT_SIDEBAR_NAV_LAYOUT } from '@canopy/protocol/sidebar';
// The one sanctioned import of the component symbol in `apps/web`. The
// `no-restricted-imports` exemption for this path lives in
// `apps/web/eslint.config.mjs`, next to the rule it exempts, so the two are
// read together.
import {
  OrgContextEmptyState,
  SidebarSurface,
  snapshotWorkspaceMatchesContext,
  type SidebarAdditionalProject,
  type SidebarChatSearchHost,
  type SidebarSurfaceProps,
} from '@canopy/ui-app';
import { SharedContainerOwnerDepartureNotices } from '@canopy/ui-shared/components';
import { useRemoteControlOrgProjectCatalog } from '../org-project-catalog-context';
import { PersonalCatalogRows } from '../personal-catalog-rows';
import { DEFAULT_COWORK_WORKSPACE_ID } from '@canopy/protocol/ui-labels';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import { sidebarPolicyProps } from './sidebar-policy';
import { recordSidebarWorktreeRow } from './sidebar-worktree-rows';
import { useSpaceNotificationSettings } from './use-space-notification-settings';
import { useSharedContainerOwnerDepartures } from '../use-shared-container-owner-departures';
import { SharedContainerOwnerDeparturesFeedback } from '../shared-container-owner-departures-feedback';
import { useRemoteControlBrowserSession } from '../use-remote-control-browser-session';
import { routeSidebarNavItemActions } from '../sidebar-nav-actions';
import {
  useSidebarChromeValue,
  useSidebarNavigateHref,
  useSidebarValue,
} from './use-sidebar-live-source';
import { useSidebarSearchInventory } from './use-sidebar-search-inventory';
import {
  useSidebarNavLayoutStore,
  useSidebarSectionsStore,
} from './sidebar-context';
import { useWebSidebarNavLayout } from './web-sidebar-nav-layout';
import { WebCustomizeSidebarModal } from './web-customize-sidebar-modal';
import { useBaselineBotsSection } from './baseline-bots-section';

/**
 * Props the POLICY owns. A host cannot pass these directly — that is the
 * whole point, and it is why they are subtracted from the prop type rather
 * than merely discouraged.
 */
export interface AppSidebarProps {
  readonly variant: SidebarSurfaceProps['variant'];
}

/**
 * Canonical testids.
 *
 * `portal-*` won: it is what the ~19 sidebar suites and the four web Playwright
 * specs already select, and what the desktop Electron specs select from the
 * same surface. Hosts may still override (the mobile drawer, for instance),
 * but the default is one vocabulary rather than two.
 */
const CANONICAL_TEST_IDS: NonNullable<SidebarSurfaceProps['testIds']> = {
  root: 'remote-control-sidebar',
  scroll: 'remote-control-sidebar-scroll',
  loading: 'remote-control-sidebar-hydrating',
  empty: 'remote-control-sidebar-empty',
  workspaceList: 'remote-control-workspace-list',
};

export function AppSidebar({ variant }: AppSidebarProps): JSX.Element {
  // `/chat` polls the account's departure notices (`SidebarFrame`); every
  // other route reads them once here. Either way the notices show on every
  // route, so the Projects header keeps its place across a navigation.
  const pollsDepartureNotices = isChatRoutePathname(usePathname());
  const sections = useSidebarSectionsStore();
  const value = useSidebarValue();
  const chrome = useSidebarChromeValue();
  const navigateHref = useSidebarNavigateHref();
  const { context, catalog } = useRemoteControlOrgProjectCatalog();
  // The rows and the searchable chats, as the search palette reads them.
  const {
    snapshot,
    context: sidebarContext,
    candidates,
  } = useSidebarSearchInventory(value);
  // A first read that failed leaves `degraded` with no rows. That is "contents
  // unavailable", not "no projects", and it must never render as the empty
  // state.
  const catalogUnavailable =
    context !== null &&
    catalog.degraded &&
    catalog.projects.length === 0 &&
    snapshot.workspaces.length === 0;
  // In an organization context the painted rows are the scoped snapshot, not
  // the host's full inventory, so the host's own empty/ready verdict does not
  // apply. Its waiting/loading states still do: the catalog cannot settle
  // before the shell does, and reporting `empty` while either is in flight
  // flashes "No projects yet" over rows that are about to arrive.
  const orgContentState: SidebarSurfaceProps['contentState'] =
    context === null
      ? value.contentState
      : value.contentState === 'waiting' || value.contentState === 'loading'
        ? value.contentState
        : catalog.loaded === false
          ? 'loading'
          : // An organization with no set-up projects renders its own empty
            // state inside the list (`renderContextEmptyState`), as desktop
            // does, rather than the host's generic one.
            'ready';
  const {
    enabled: contextEnabled,
    workspaceContext,
    organizations,
  } = useWorkspaceContextOrganizations();
  const ownerDepartures = useSharedContainerOwnerDepartures(
    pollsDepartureNotices ? undefined : 'rail',
  );
  const organizationName =
    context === null
      ? undefined
      : (organizations.find(
          (organization) => organization.id === context.organizationId,
        )?.name ?? 'this organization');
  // Desktop's empty organization sidebar, from the same shared component
  // (CAN-3537): one `None found` row (CAN-3550). The Projects header's "+"
  // adds a project, so the row carries no action.
  const renderContextEmptyState = useMemo(
    () =>
      context === null || organizationName === undefined
        ? undefined
        : (): ReactNode => (
            <OrgContextEmptyState unavailable={catalogUnavailable} />
          ),
    [context, organizationName, catalogUnavailable],
  );
  const personalCatalogVisible =
    contextEnabled && workspaceContext.kind === 'personal';
  const chatSearchHost = useMemo(
    (): SidebarChatSearchHost => ({
      hydrating: value.chatSearchHydrating,
      onSelectResult: value.onChatSearchSelect,
      candidates,
    }),
    [value.chatSearchHydrating, value.onChatSearchSelect, candidates],
  );

  // Per-space notification choices (CAN-3615) are the viewer's own server
  // setting, not a command to the paired desktop, so they are offered on every
  // route rather than through the mutation policy. A row offers them once the
  // desktop has projected the space's server id onto it.
  const session = useRemoteControlBrowserSession();
  const notificationSpaceIds = useMemo(() => {
    const ids = new Map<string, string>();
    for (const worktree of snapshot.worktrees) {
      if (worktree.notificationSpaceId)
        ids.set(
          `${worktree.workspaceLocalId}\u001f${worktree.localId}`,
          worktree.notificationSpaceId,
        );
    }
    for (const chat of snapshot.standaloneChats) {
      if (
        chat.projectLocalId &&
        chat.workEntryId &&
        chat.workEntryNotificationSpaceId
      )
        ids.set(
          `${chat.projectLocalId}\u001f${chat.workEntryId}`,
          chat.workEntryNotificationSpaceId,
        );
    }
    return ids;
  }, [snapshot.worktrees, snapshot.standaloneChats]);
  const resolveNotificationSpaceId = useCallback(
    (workspaceLocalId: string, worktreeLocalId: string): string | undefined =>
      notificationSpaceIds.get(`${workspaceLocalId}\u001f${worktreeLocalId}`),
    [notificationSpaceIds],
  );
  const notificationProps = useSpaceNotificationSettings({
    accountKey:
      session.spaceNotificationSettingsEnabled === true
        ? session.sessionId
        : null,
    resolveSpaceId: resolveNotificationSpaceId,
  });

  const projectListRetainedWorkspaceIds =
    value.surfaceProps.projectListRetainedWorkspaceIds;

  // Off `/chat` the rail lists the app-wide Bots read in the Bots section's
  // place, as `/chat` does, instead of the Orchestrator row.
  const baselineBotsSection = useBaselineBotsSection(
    value.botsHandOff,
    sections,
    variant === 'drawer',
  );

  // Customize sidebar: the account's nav rows and sections, opened from the
  // More menu.
  const navLayoutStore = useSidebarNavLayoutStore();
  const navLayout = useWebSidebarNavLayout(navLayoutStore);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const customizeOffered =
    navLayoutStore !== undefined && sections !== undefined;
  const botsSectionShown =
    baselineBotsSection !== null ||
    value.surfaceProps.botsSection !== undefined;

  const testIds = value.surfaceProps.testIds;
  const navItemActions = value.surfaceProps.navItemActions;
  const routedNavItemActions = routeSidebarNavItemActions(
    navItemActions,
    chrome,
  );

  const renderSurface = (
    additionalProjects?: readonly SidebarAdditionalProject[],
    additionalRows?: ReactNode,
  ): JSX.Element => (
    // Deliberately NOT keyed on `value.tier`. The baseline -> live flip is a
    // data handoff, and keying on it unmounted the whole rail: every
    // `useState` inside `SidebarSurface` is interaction state — the chat
    // search disclosure, the create and workspaces menus, and the pending
    // delete, worktree, and settings dialogs — so anything the user had open
    // inside the baseline window silently vanished when the live source
    // claimed. Collapse, sort and paging live in the account's sections
    // store, above this mount, so they are the same on every tier and route.
    <SidebarSurface
      {...value.surfaceProps}
      {...(baselineBotsSection === null
        ? {}
        : {
            botsSection: baselineBotsSection,
            onOpenAppAdvisor: undefined,
          })}
      sections={sections}
      {...(navLayout === undefined ? {} : { navLayout })}
      {...(customizeOffered
        ? { onCustomizeSidebar: (): void => setCustomizeOpen(true) }
        : {})}
      // The server paints the flat worktree list and the rail switches to the
      // item-group list once it can edit groups: one 1px rhythm in both, so no
      // row moves at hydration (CAN-3751).
      worktreeRowGap="hairline"
      worktreeHoverPreview
      onWorktreeRowElement={recordSidebarWorktreeRow}
      footerCallout={value.surfaceProps.footerCallout}
      // Not a remount, but the command handlers DO change with it, so the
      // surface drops its command-bound dialogs on a change here and keeps the
      // user's own search, menus, and collapse.
      //
      // The POLICY is part of that identity, not just the tier. `/chat` keeps
      // owning the live tier while `commandsDisabled` flips its policy to
      // `navigation-only` — a paired desktop going offline does exactly that —
      // and the mutation handlers disappear on that transition too.
      dataOwnerId={`${value.tier}:${value.policy.kind}`}
      variant={variant}
      snapshot={snapshot}
      context={sidebarContext}
      selection={value.selection}
      additionalProjects={additionalProjects}
      projectListRetainedWorkspaceIds={projectListRetainedWorkspaceIds}
      renderContextEmptyState={
        renderContextEmptyState ?? value.surfaceProps.renderContextEmptyState
      }
      // The live source's rows (an offline cloud, CAN-6093) and this rail's
      // own footer both show.
      additionalRows={
        additionalRows === undefined ||
        value.surfaceProps.additionalRows === undefined ? (
          (additionalRows ?? value.surfaceProps.additionalRows)
        ) : (
          <>
            {value.surfaceProps.additionalRows}
            {additionalRows}
          </>
        )
      }
      contentState={
        personalCatalogVisible && orgContentState === 'empty'
          ? 'ready'
          : orgContentState
      }
      // Chats arrives with the snapshot; its mutation callbacks may be absent
      // during hydration or while the paired desktop is reconnecting.
      loadingChatsSection
      onSelect={value.surfaceProps.onSelect ?? ((): void => {})}
      chatSearch={chatSearchHost}
      // The full menu on every route — New Task, Advisor, the nav rows and
      // More — because this is ONE rail the user watches across a client-side
      // navigation, not two sidebars that merely resemble each other. Opening
      // Account must not restyle it.
      chrome="full"
      // Desktop's profile (web chat parity, slice 6). Fixed here rather than
      // per host for the same reason.
      rowPresentation="detailed"
      chatSearchPresentation="nav-row"
      navItemActions={routedNavItemActions}
      // Rail links route client-side on every tier, so leaving `/chat` for
      // Marketplace or Pipelines keeps the shell instead of reloading it.
      onNavigateHref={navigateHref}
      // AFTER the spread: the policy is authoritative over anything a host
      // managed to carry in, and it emits an explicit `undefined` per withheld
      // key so a stale handler cannot survive.
      {...sidebarPolicyProps(value.policy)}
      {...notificationProps}
      sharedWithMeNotices={
        ownerDepartures.notices.length > 0 || ownerDepartures.error !== null ? (
          <div className="flex flex-col gap-2">
            <SharedContainerOwnerDepartureNotices
              presentation="row"
              notices={ownerDepartures.notices}
              dismissingIds={ownerDepartures.dismissingIds}
              onDismiss={(noticeId): void => {
                void ownerDepartures.dismiss(noticeId);
              }}
            />
            <SharedContainerOwnerDeparturesFeedback {...ownerDepartures} />
          </div>
        ) : undefined
      }
      testIds={{ ...CANONICAL_TEST_IDS, ...testIds }}
    />
  );
  const customizeModal =
    customizeOpen && navLayoutStore !== undefined && sections !== undefined ? (
      <WebCustomizeSidebarModal
        navLayout={navLayout ?? DEFAULT_SIDEBAR_NAV_LAYOUT}
        navItemActions={routedNavItemActions}
        appAdvisorShown={
          value.surfaceProps.onOpenAppAdvisor !== undefined &&
          baselineBotsSection === null
        }
        botsSectionShown={botsSectionShown}
        sections={sections}
        navLayoutStore={navLayoutStore}
        onClose={(): void => setCustomizeOpen(false)}
      />
    ) : null;
  if (catalogUnavailable) {
    // The list's own empty state says the catalog could not be read.
    return (
      <>
        {renderSurface()}
        {customizeModal}
      </>
    );
  }
  // The paired desktop's Personal projects are already listed, so the web
  // list's emptiness says nothing is missing (desktop shows no such hint).
  const listsPersonalProjects = snapshot.workspaces.some(
    (workspace) =>
      !('placeholder' in workspace && workspace.placeholder !== undefined) &&
      workspace.localId !== DEFAULT_COWORK_WORKSPACE_ID &&
      snapshotWorkspaceMatchesContext(workspace, { kind: 'personal' }),
  );
  // While the rail's own rows are still loading it cannot know yet whether
  // Personal projects are listed, so the hint waits: shown beside the
  // skeleton, it vanished again the moment those rows arrived.
  const railRowsPending =
    value.contentState === 'loading' || value.contentState === 'waiting';
  // Always through `PersonalCatalogRows`: swapping it in and out as the
  // context resolves changed the element above the surface and remounted the
  // whole rail, dropping its menus and search.
  return (
    <>
      <PersonalCatalogRows
        enabled={personalCatalogVisible}
        listsOtherProjects={listsPersonalProjects || railRowsPending}
      >
        {(projects, footer): JSX.Element =>
          personalCatalogVisible
            ? renderSurface(projects, footer)
            : renderSurface()
        }
      </PersonalCatalogRows>
      {customizeModal}
    </>
  );
}
