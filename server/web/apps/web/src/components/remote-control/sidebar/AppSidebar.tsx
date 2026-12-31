'use client';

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

export interface AppSidebarProps {
  readonly variant: SidebarSurfaceProps['variant'];
}

const CANONICAL_TEST_IDS: NonNullable<SidebarSurfaceProps['testIds']> = {
  root: 'remote-control-sidebar',
  scroll: 'remote-control-sidebar-scroll',
  loading: 'remote-control-sidebar-hydrating',
  workspaceList: 'remote-control-workspace-list',
};

export function AppSidebar({ variant }: AppSidebarProps): JSX.Element {
  const pollsDepartureNotices = isChatRoutePathname(usePathname());
  const sections = useSidebarSectionsStore();
  const value = useSidebarValue();
  const chrome = useSidebarChromeValue();
  const navigateHref = useSidebarNavigateHref();
  const { context, catalog } = useRemoteControlOrgProjectCatalog();
  const {
    snapshot,
    context: sidebarContext,
    candidates,
  } = useSidebarSearchInventory(value);
  const catalogUnavailable =
    context !== null &&
    catalog.degraded &&
    catalog.projects.length === 0 &&
    snapshot.workspaces.length === 0;
  const orgContentState: SidebarSurfaceProps['contentState'] =
    context === null
      ? value.contentState
      : value.contentState === 'waiting' || value.contentState === 'loading'
        ? value.contentState
        : catalog.loaded === false
          ? 'loading'
          : 'ready';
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

  const baselineBotsSection = useBaselineBotsSection(
    value.botsHandOff,
    sections,
    variant === 'drawer',
  );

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
      worktreeRowGap="hairline"
      worktreeHoverPreview
      onWorktreeRowElement={recordSidebarWorktreeRow}
      footerCallout={value.surfaceProps.footerCallout}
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
      loadingChatsSection
      onSelect={value.surfaceProps.onSelect ?? ((): void => {})}
      chatSearch={chatSearchHost}
      chrome="full"
      rowPresentation="detailed"
      chatSearchPresentation="nav-row"
      navItemActions={routedNavItemActions}
      onNavigateHref={navigateHref}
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
    return (
      <>
        {renderSurface()}
        {customizeModal}
      </>
    );
  }
  const listsPersonalProjects = snapshot.workspaces.some(
    (workspace) =>
      !('placeholder' in workspace && workspace.placeholder !== undefined) &&
      workspace.localId !== DEFAULT_COWORK_WORKSPACE_ID &&
      snapshotWorkspaceMatchesContext(workspace, { kind: 'personal' }),
  );
  const railRowsPending =
    value.contentState === 'loading' || value.contentState === 'waiting';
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
