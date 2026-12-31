import {
  McpDeleteCleanupNotice,
  McpRemovalRepair,
  useMcpDeleteCleanupNotice,
} from '@canopy/ui-app/capability';
import { useCursorHarnessState } from '@/hooks/useCursorHarnessState';
import { brand } from '@/lib/brand';
import type { CustomizeRowMenuItem } from '@canopy/ui-shared/components/CustomizeRowMenu';
import { isLocalCollectionConfig } from '@canopy/protocol/collections';
import {
  Stack,
  Button,
  HarnessCatchUpNotice,
} from '@canopy/ui-shared/components';
import type { PluginMcpNavigationTarget } from '@canopy/ui-shared/components';
import {
  CustomizeSearchRow,
  CustomizeModeTabs,
  CustomizeTabSections,
  type CustomizeTabSectionsProps,
  useCustomizeDiscoveryEnabled,
  useCustomizeDiscoveryFilters,
  useCustomizeSharedWithMe,
  useResetCustomizeDiscovery,
  useCollectionUpdateSummaries,
  usePublicCollectionShareFreshness,
  EMPTY_INSTALLED_STATUS_SNAPSHOT,
  MarketplaceUnshareAction,
  buildCustomizeTabModel,
  customizeFoldsSingleKeyPlugins,
  effectiveInstalledStatusFilter,
  mcpSharedPluginEntryIds,
  type CustomizeUpdateKind,
  type InstalledStatusSnapshot,
  useOpenCreatedCustomItem,
  useResourceContext,
  type CustomizeMcpRowActions,
  type McpNeedsYouHost,
  type McpTestTarget,
} from '@canopy/ui-app/capability';
import { useCapabilities, useCanopyClient } from '@canopy/app-state';
import type { MarketplaceSource } from '@canopy/app-core/client';
import {
  EMPTY_MARKETPLACE_SOURCE_PLUGIN_FILTERS,
  MarketplaceSourceAddDialog,
  MarketplaceSourceDetail,
  MarketplaceSourcesList,
  MarketplacesManagePage,
  useMarketplaceSources,
  useMarketplaceSourcesAccess,
  type MarketplaceSourcePluginFilters,
} from '@canopy/ui-app/marketplace-sources';
import {
  scrollSectionToTop,
  useSidebarSectionRoot,
} from '@canopy/ui-app/sidebar';
import {
  formatMarketplaceRemoveBodyCopy,
  marketplaceSourceValidProviders,
} from '@/client/marketplace-source-summary';
import { isFeatureSurfaceAvailable } from '@canopy/app-core/gating';
import { CuratedPipelinePreview } from '../pipeline/CuratedPipelinePreview';
import { curatedPipelineId } from '../pipeline/pipeline-catalog-entry';
import {
  type JSX,
  type ReactNode,
  type RefObject,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useLayoutEffect,
  useState,
} from 'react';
import { PageTitlebar } from '../shared/PageTitlebar';
import { PageContent } from '../shared/PageContent';
import { useMarketplaceList } from '../../hooks/useMarketplaceList';
import {
  followOpenEntry,
  recordedListingIds,
} from '../../lib/plugins/followOpenEntry';
import { useCuratedMcpServers } from '../../hooks/useCuratedMcpServers';
import { useMcpServerList } from '../../hooks/useMcpServerList';
import { useMcpNeedsYouHost } from './use-mcp-needs-you-host';
import { curatedMcpDesktopOnly } from '@canopy/protocol/mcp-catalog';
import { useHarnessCatchUp } from '../../hooks/useHarnessCatchUp';
import { useSkillList } from '../../hooks/useSkillList';
import { useCustomizeSkillUpdates } from '../../hooks/useCustomizeSkillUpdates';
import { usePublisherSkills } from '../../hooks/usePublisherSkills';
import {
  useCapabilityMarketplaceInventory,
  type CapabilityMarketplaceInventory,
} from '../../hooks/useCapabilityMarketplaceInventory';
import { mcpConnectErrorCodeTitle } from '@canopy/ui-shared/lib';
import { formatRelativeTime } from '@/lib/format';
import { mcpHasMultipleTargets } from '@canopy/ui-shared/lib/mcp-row-health';
import { McpServerDialog } from './McpServersTab';
import { AddSkillsModal, CreateSkillModal } from './SkillsTab';
import { CollectionModal } from './CollectionsTab';
import { ErrorBanner } from '../shared';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { McpServerLogo } from '../shared/McpServerLogo';
import { summarizeLoadErrors } from '@/lib/summarizeLoadErrors';
import {
  buildInstalledSkillEntry,
  buildUnifiedPluginEntries,
  collectEntryCategories,
  curatedCatalogFromMarketplaces,
  marketplaceTitleCase,
  findAccountMcpRow,
  pickerMcpServers,
  searchUnifiedEntries,
  buildMarketplaceBrowseGroups,
  marketplaceCategoryPageEntries,
  localAgentIdFromEntryId,
  pendingLocalAgentEntry,
  pendingSharedAutomationEntry,
  type UnifiedPluginEntry,
  visibleEntryId,
} from '../../lib/unifiedPluginEntries';
import { marketplaceBrowseNameKey } from '../../lib/marketplaceBrowseCuration';
import {
  ROLE_PLUGIN_RECOMMENDATIONS,
  resolveRolePluginRecommendations,
} from '@canopy/desktop-shared/lib/role-plugin-recommendations';
import { useAutomationsStore } from '@/stores/automationsStore';
import { AutomationUpdateModal } from '../automations/AutomationUpdateModal';
import { useAutomationUpdateSource } from '../automations/useAutomationUpdateSource';
import { useCustomizeWorkflowActions } from '../plugins/useCustomizeWorkflowActions';
import { useSavedProfileRoles } from '@/hooks/useSavedProfileRoles';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { PluginsDiscoveryList } from '../plugins/PluginsDiscoveryList';
import type { PluginsDiscoverySectionId } from '../plugins/pluginsDiscoverySections';
import { PluginEntryDetail } from '../plugins/PluginEntryDetail';
import type { MarketplaceUnshareKind } from '@canopy/ui-shared/lib/marketplace-unshare';
import {
  followMarketplaceUnshare,
  unshareMarketplaceResource,
  unshareOwnerName,
} from '@/lib/marketplaceUnshare';
import { PipelineCatalogStatus } from '../plugins/PipelineCatalogStatus';
import { AutomationCatalogStatus } from '../plugins/AutomationCatalogStatus';
import {
  accountRowOf,
  customizeMcpSurfaceInForeground,
} from '../mcp/accountMcpActionRequests';
import { useAccountMcpActionRequests } from '../mcp/useAccountMcpActionRequests';
import { accountMcpConnectionKey } from '@/hooks/useAccountMcpActions';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useWorkspaceContextReset } from '@/hooks/useWorkspaceContextReset';
import { useProviderConnectors } from '@/hooks/useProviderConnectors';
import { advertisesProviderConnector } from '@/lib/unifiedPluginEntries';
import { SharePluginModal } from '@/components/plugins/SharePluginModal';
import {
  desktopSectionRoot,
  useNavigationStore,
  type CapabilityMarketplaceTabId,
  type CapabilityMarketplaceReturnTarget,
  type PluginsPresentationLocation,
  type PipelineReturnTarget,
} from '@/stores/navigationStore';
import {
  DEFAULT_MCP_HTTP_AUTH_HANDLER,
  type PluginsManagementSectionId,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import type {
  McpServerStatusEntry,
  McpServerIndexEntry,
  AccountMcpConnection,
  McpHttpAuthHandler,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  CUSTOMIZE_SECTION_SUBTITLE,
  EmptyState,
  PageHeader,
  MarketplaceSearchField,
  PageSearchRow,
  PluginsAddCustomMenu,
  Notice,
  NoticeButton,
  PluginsPipelineFilters,
  RefreshButton,
  useOverlayEscape,
  CustomizeBreadcrumbs,
  clearAgentDetailTabRestore,
} from '@canopy/ui-shared/components';
import {
  customizeDiscoveryTabs,
  customizeDiscoveryFiltersForLanding,
  customizeDiscoveryLanding,
  isCustomizeDiscoveryTab,
  DEFAULT_PIPELINE_FILTERS,
  type MarketplaceCatalogTabId,
  type MarketplaceFocusSection,
  marketplaceEntityTypeLabel,
  marketplaceShareAction,
  marketplaceTypeTabs,
  marketplaceEntryInTab,
  marketplaceTabForKind,
  normalizeMarketplaceNavigation,
  marketplaceManagementDestination,
  pipelineFiltersActive,
  type MarketplaceEntryShareState,
  type PipelineFilterValues,
  type UnifiedEntryHarnessInstallFailure,
  usePendingMcpDeleteCleanups,
} from '@canopy/ui-shared/lib';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import {
  parseInstalledStatusFilter,
  type InstalledStatusFilterValue,
} from '@canopy/ui-shared/lib/installed-item-status';
import { useShareAction } from '@/hooks/useShareAction';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { useMarketplaceOwnedShare } from '../plugins/useMarketplaceOwnedShare';
import {
  createMarketplaceEntryShareResolver,
  refreshMarketplaceEntryShareResolution,
  marketplaceEntryShareState,
  pluginShareRefKey,
  type MarketplaceShareResolution,
  type PluginShareTarget,
} from '../plugins/marketplaceShareResolution';
import { projectDesktopMarketplaceInventory } from '@/lib/pluginInstallStatus';
import { CUSTOM_SKILL_SOURCE_ID } from '@/lib/sharedSkillImport';
import { useSkillsChangedRefresh } from '@/lib/skillsChanged';
import { COLLECTIONS_CHANGED_EVENT } from '../share/installReveal';
import { openInAppAgentInstall } from '../share/usePublicShareLanding';
import { marketplaceEntryInstallLink } from '@/lib/sharedResourceInstallLink';
import { useDesktopInstalledItemStatuses } from '@/hooks/useDesktopInstalledItemStatuses';
import { useOfferedPluginHarnesses } from '@/hooks/useOfferedPluginHarnesses';
import { useInstalledShareSourceHashes } from '@/hooks/useInstalledShareSourceHashes';
import { useOrganizationProvidedEntries } from '@/hooks/useOrganizationProvidedEntries';
import { installedEntryStatusStates } from '@canopy/ui-shared';
import { addToast } from '@/stores/toastStore';
import { AgentModelModal } from '../agents/AgentModelModal';
import { DeleteConfirmModal } from '../shared/DeleteConfirmModal';
import { DeleteAgentMessage } from './DeleteAgentMessage';
import { useAgentsStore } from '@/stores/agentsStore';
import { extractIpcErrorMessage } from '@/lib/errors';
import { modelPresetErrorMessage } from '@/lib/modelPresetErrors';
import type { SaveAgentModelRequest } from '@canopy/execution-engine/types/agent-models';
import type { SharedSkillSummary } from '@canopy/desktop-shared/types/skills';
import { resolveSharedResourceErrorMessage } from '@/lib/sharedResourceErrors';
import { installDesktopCustomizeTelemetry } from '@/lib/customizeTelemetry';
import { useChatStore } from '@/stores/chatStore';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import {
  mcpDeviceConnectTarget,
  mcpDeviceEditTarget,
  mcpKeyedRowConfigId,
  mcpRowConnectEligibility,
  mcpRowTestEligibility,
  mcpRowConnectIsCurrent,
  mcpRowTestRun,
  runMcpRowConnect,
} from './mcpDeviceTestTarget';
import { useMcpRowReadiness } from './useMcpRowReadiness';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { mcpSignInTargetKey } from '@canopy/app-state/mcp-sign-in';
import { useCuratedMcpRowSignIn } from './useCuratedMcpRowSignIn';
import { useMcpSignInPlacementDriver } from '@canopy/ui-app/capability';
import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import {
  desktopMcpSignInPlacementPort,
  desktopMcpSignInPlacements,
  useDesktopSettledScopeKey,
} from '@/lib/mcpSignInPlacement';
import { reloadMcpAccountProjects } from '@/lib/workspaceDefaultMcp';

// Customize analytics (CAN-6806); no visible effect.
installDesktopCustomizeTelemetry();

/**
 * Curated MCP browse. The event used to be handled by `McpServersTab`, but the
 * redesign removed the curated Browse affordance from the MCP section and gave
 * discovery ownership of it (API-2153, design section 5).
 */
function entryUsesDetailPage(
  entry: UnifiedPluginEntry,
  mcpServers: readonly McpServerIndexEntry[],
): boolean {
  const ref = entry.ref;
  // Every installed skill, custom ones included, opens as a page (CAN-3483);
  // editing a custom skill opens its editor dialog over that page.
  if (ref.type === 'skill') return true;
  if (ref.type === 'local-mcp')
    return !findAccountMcpRow(mcpServers, ref.serverId);
  if (ref.type === 'curated-mcp') return true;
  return true;
}

/** Every curated name any role can recommend, in first-seen order. */
const ROLE_RECOMMENDATION_NAMES = Array.from(
  new Set(Object.values(ROLE_PLUGIN_RECOMMENDATIONS).flat()),
);

// ---------------------------------------------------------------------------
// Discovery helpers
// ---------------------------------------------------------------------------

/** The local-agent dialog the page hosts over discovery or a detail. */
type AgentDialog =
  | { mode: 'create' }
  | { mode: 'edit'; agentId: string }
  | { mode: 'delete'; agentId: string };

function noopOpenAccountSettings(): void {}

// ---------------------------------------------------------------------------
// PluginsPage main export
// ---------------------------------------------------------------------------

interface PluginsPageProps {
  onOpenAccountSettings?: () => void;
}

/**
 * Unified capability marketplace (API-2153 / CAN-1565 / CAN-1567).
 *
 * The page IS discovery: search over one unified list of
 * curated plugins, curated/local MCP "apps", local/shared skills, pipelines,
 * and Collections. Installed content collapses into the Installed section, and
 * the technical add-flows live behind the "Add" dropdown — each item
 * opening the pre-existing dialog.
 */
const SCROLL_PRESENTATION_WRITE_DELAY_MS = 150;
/**
 * One value for the Updates section and the Update available filter offer,
 * so the two cannot drift (CAN-5309).
 */
const CUSTOMIZE_SUPPORTED_UPDATE_KINDS: readonly CustomizeUpdateKind[] = [
  'skill',
  'automation',
  'collection',
];
/**
 * The test id of each connectable harness's row on Settings, Providers,
 * where "Connect a harness" lands.
 */
const HARNESS_PROVIDER_ROW_TEST_IDS: Readonly<Record<'cursor', string>> = {
  cursor: 'cursor-connection',
};

interface RowUnshareTarget {
  readonly kind: MarketplaceUnshareKind;
  readonly shareId: string;
  readonly name: string;
  readonly owner: { readonly type: string; readonly name?: string | null };
  readonly canDelete?: boolean;
}

function unshareTarget(
  kind: MarketplaceUnshareKind,
  shareId: string,
  share: Omit<RowUnshareTarget, 'kind' | 'shareId'>,
): RowUnshareTarget {
  return {
    kind,
    shareId,
    name: share.name,
    owner: share.owner,
    canDelete: share.canDelete,
  };
}

/** The account share behind a Shared by me row, from the page's lists. */
function rowUnshareTarget(
  entry: UnifiedPluginEntry,
  inventory: Pick<
    CapabilityMarketplaceInventory,
    'sharedSkills' | 'sharedCollections' | 'sharedAgents' | 'sharedPlugins'
  >,
): RowUnshareTarget | null {
  const ref = entry.ref;
  if (ref.type === 'shared-skill') {
    const share = inventory.sharedSkills.find((row) => row.id === ref.skillId);
    return share ? unshareTarget('skill', share.id, share) : null;
  }
  if (ref.type === 'shared-collection') {
    const share = inventory.sharedCollections.find(
      (row) => row.id === ref.collectionId,
    );
    return share ? unshareTarget('collection', share.id, share) : null;
  }
  if (ref.type === 'shared-agent') {
    const share = inventory.sharedAgents.find((row) => row.id === ref.agentId);
    return share ? unshareTarget('agent', share.id, share) : null;
  }
  if (ref.type === 'shared-plugin') {
    const share = inventory.sharedPlugins.find(
      (row) => row.externalId === ref.pluginId,
    );
    return share ? unshareTarget('plugin', share.externalId, share) : null;
  }
  return null;
}

/**
 * The page Customize shows, in its content's precedence: an entry, an open
 * marketplace source, a category, the Marketplaces page, the Installed view
 * or the root list, each but an entry within its tab. Repair hides and starts
 * over when this changes (CAN-7362).
 */
function customizeShownPageKey(page: {
  readonly entryId: string | null;
  readonly tab: CapabilityMarketplaceTabId;
  readonly sourceId: string | null;
  readonly categoryId: string | null;
  readonly marketplaces: boolean;
  readonly installed: boolean;
}): string {
  if (page.entryId !== null) return JSON.stringify(['entry', page.entryId]);
  if (page.sourceId !== null)
    return JSON.stringify(['source', page.tab, page.sourceId]);
  if (page.categoryId !== null)
    return JSON.stringify(['category', page.tab, page.categoryId]);
  if (page.marketplaces) return JSON.stringify(['marketplaces', page.tab]);
  return JSON.stringify([page.installed ? 'installed' : 'root', page.tab]);
}

/** Looks the bridge up when a read starts, not when the page mounts. */
function listMcpStatuses(): Promise<McpServerStatusEntry[]> {
  return window.mcpServers.listStatus();
}

/**
 * The cleanup notice sits near the top of the list, so a Delete confirmed far
 * down the list, or one made on a detail whose close restores the list's
 * scroll position, can leave it off screen, and the deleted server has no row
 * left to lead back to Repair (CAN-7362). Call this after the detail scroll
 * restore: once the list shows, a notice reported since the list last showed
 * scrolls into view once. Notices present at mount, an older notice shown
 * again after a dismissal, and every other return keep the position. Returns
 * the ref for the notice element.
 */
function useRevealReportedMcpCleanupNotice(
  detailEntryId: string | null,
): RefObject<HTMLDivElement | null> {
  const noticeRef = useRef<HTMLDivElement>(null);
  const pending = usePendingMcpDeleteCleanups();
  const notice = pending[pending.length - 1] ?? null;
  // Reports are new objects, so one missing here is new since the list last
  // showed. Those present at mount count as seen.
  const seenReportsRef = useRef(pending);
  useEffect(() => {
    // A detail shows the notice itself; the list reveals it when it closes.
    if (detailEntryId !== null) return;
    if (notice !== null && !seenReportsRef.current.includes(notice))
      noticeRef.current?.scrollIntoView({ block: 'nearest' });
    seenReportsRef.current = pending;
  }, [detailEntryId, notice, pending]);
  return noticeRef;
}

export function PluginsPage({
  onOpenAccountSettings,
}: PluginsPageProps): JSX.Element {
  const savedPresentation = useRef(
    useNavigationStore.getState().pluginsPresentation,
  ).current;
  const [query, setQuery] = useState(savedPresentation?.browse.query ?? '');
  const deferredQuery = useDeferredValue(query);

  // --- Data sources (composed through existing hooks and wire contracts) ---
  // Exactly one `useMarketplaceList` for the whole surface: the hook loads on
  // mount and its `upsert`/`removal` mutators are per-instance, so every
  // section is fed from here rather than mounting a second copy.
  const {
    cache,
    loading,
    error,
    reload: reloadMarketplaces,
    refresh: refreshMarketplaces,
  } = useMarketplaceList();
  const {
    skills,
    loading: skillsLoading,
    error: skillsError,
    refresh: refreshSkills,
    refreshOrThrow: refreshSkillsOrThrow,
  } = useSkillList();
  const skillUpdates = useCustomizeSkillUpdates(refreshSkills);
  const updateSkillEntry = skillUpdates.update;
  const {
    servers,
    loading: mcpLoading,
    error: mcpError,
    refresh: refreshServers,
    accountConnectionsAvailable,
    accountConnectionsUnavailableReason,
  } = useMcpServerList();
  // A sign-in's "All projects" choice claims once its account connects,
  // whichever connector page is open (CAN-8552).
  const placementScopeKey = useDesktopSettledScopeKey();
  const placementAccounts = useMemo(
    () =>
      accountConnectionsAvailable === true
        ? flattenMcpServerRows(servers).flatMap((row) =>
            row.scope === 'account' && row.accountConnection
              ? [row.accountConnection]
              : [],
          )
        : null,
    [accountConnectionsAvailable, servers],
  );
  useMcpSignInPlacementDriver(desktopMcpSignInPlacements, {
    ...desktopMcpSignInPlacementPort,
    observed: {
      accountKey: null,
      scopeKey: placementScopeKey,
      accounts: placementAccounts,
    },
    onPlaced: (): void => void reloadMcpAccountProjects(),
  });
  // Repair lists device servers by ID; an account row's device copies count.
  const mcpServerNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const server of servers) {
      names.set(server.id, server.name);
      for (const copy of server.deviceCopies ?? [])
        names.set(copy.id, copy.name);
    }
    return names;
  }, [servers]);
  const {
    entries: curatedMcpServers,
    loading: curatedMcpLoading,
    error: curatedMcpError,
    refresh: refreshCuratedMcp,
  } = useCuratedMcpServers();
  // One Add for every harness: try one refused harness again, for an MCP
  // server (CAN-6815) or a plugin (CAN-6816).
  const [harnessRetryError, setHarnessRetryError] = useState<string | null>(
    null,
  );
  const canRetryHarnessInstall =
    window.mcpServers.retryHarnessInstall !== undefined ||
    window.plugins.retryHarnessInstall !== undefined;
  const handleRetryHarnessInstall = useCallback(
    (
      _entry: UnifiedPluginEntry,
      failure: UnifiedEntryHarnessInstallFailure,
    ): void => {
      const retry =
        failure.item !== undefined
          ? window.plugins
              .retryHarnessInstall?.({
                item: failure.item,
                harness: failure.harness,
              })
              .then(() => reloadMarketplaces())
          : window.mcpServers
              .retryHarnessInstall?.({
                serverId: failure.serverId,
                harness: failure.harness,
              })
              .then(() => refreshServers());
      if (retry === undefined) return;
      setHarnessRetryError(null);
      void retry.catch((cause: unknown) => {
        const appError = toAppError(cause);
        setHarnessRetryError(
          appError?.detail.message.trim() || "Couldn't try that harness again.",
        );
      });
    },
    [refreshServers, reloadMarketplaces],
  );
  const savedRoles = useSavedProfileRoles();
  const previousSavedRolesRef = useRef<typeof savedRoles>(undefined);
  useEffect(() => {
    if (savedRoles === undefined) return;
    const previous = previousSavedRolesRef.current;
    previousSavedRolesRef.current = savedRoles;
    if (previous !== undefined) void reloadMarketplaces();
  }, [reloadMarketplaces, savedRoles]);
  const pickerServers = useMemo(
    (): McpServerIndexEntry[] => pickerMcpServers(servers),
    [servers],
  );
  // --- Discovery state ---
  const [category, setCategory] = useState<string | null>(
    savedPresentation?.browse.category ?? null,
  );
  /** Restricts discovery to the capability type selected in the peer tabs. */
  const [kindFilter, setKindFilter] = useState<Exclude<
    CapabilityMarketplaceTabId,
    'all'
  > | null>(
    savedPresentation?.browse.tab === 'all'
      ? null
      : (savedPresentation?.browse.tab ?? null),
  );
  // New Customize (CAN-6809, Labs): its own tabs, filter pills and one filter menu. Off, the
  // page is exactly as before.
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  // The Filter menu's harness row points at the first harness Settings
  // still offers to connect, and hides once every harness is connected.
  const cursorHarness = useCursorHarnessState(discoveryEnabled);
  const harnessToConnect =
    cursorHarness.showCursor && !cursorHarness.cursorAvailable
      ? 'cursor'
      : undefined;
  // New Customize (CAN-6811): an integration row shows and installs its copy
  // for the harness new code chats use; Ollama and others read as Claude.
  const defaultHarness = useChatStore((s) =>
    s.modelDefaults?.worktreeProvider === 'codex' ? 'codex' : 'claude',
  );
  const { filters: discoveryFilters, setFilters: setDiscoveryFilters } =
    useCustomizeDiscoveryFilters();
  const { active: sharedWithMeActive } = useCustomizeSharedWithMe();
  const resetDiscovery = useResetCustomizeDiscovery();
  // A saved tab, deep link or in-page jump to a tab New Customize removed
  // (Collections, Project templates, and Agents where agents are not listed)
  // lands on All, with Only collections or agents shown, before paint, so
  // none opens an empty view. Marketplaces keeps its view.
  useLayoutEffect(() => {
    if (
      !discoveryEnabled ||
      kindFilter === null ||
      kindFilter === 'sources' ||
      isCustomizeDiscoveryTab(kindFilter)
    )
      return;
    const landing = customizeDiscoveryLanding(kindFilter);
    setKindFilter(landing.tab === 'all' ? null : landing.tab);
    setDiscoveryFilters((current) =>
      customizeDiscoveryFiltersForLanding(current, landing),
    );
  }, [discoveryEnabled, kindFilter, setDiscoveryFilters]);
  const [pipelineFilterValues, setPipelineFilterValues] =
    useState<PipelineFilterValues>(
      savedPresentation?.browse.pipelineFilters ?? DEFAULT_PIPELINE_FILTERS,
    );
  // Every filter narrows pipelines only, so they apply on the Pipelines tab
  // alone and a choice made there never hides rows on another tab.
  const pipelineFilters =
    kindFilter === 'workflow' ? pipelineFilterValues : DEFAULT_PIPELINE_FILTERS;
  const capabilities = useCapabilities();
  const ownershipAvailable =
    isFeatureSurfaceAvailable(capabilities, 'marketplace-owned-shares') ||
    isFeatureSurfaceAvailable(
      capabilities,
      'marketplace-owned-automation-shares',
    );
  const [focusSection, setFocusSection] =
    useState<MarketplaceFocusSection | null>(null);
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(
    savedPresentation?.entry?.id ?? null,
  );
  // An agent page remembers its tab only for the back arrow from one of its
  // plugins or skills: closing the detail (a breadcrumb, a new view) or
  // leaving the page makes the next visit a fresh one.
  useEffect(() => {
    if (selectedEntryId === null) clearAgentDetailTabRestore();
  }, [selectedEntryId]);
  useEffect(() => clearAgentDetailTabRestore, []);
  const sourceClient = useCanopyClient();
  const canAddMarketplace =
    sourceClient.capabilities.marketplaceSourceAdd === true &&
    typeof sourceClient.marketplaceSources?.createAddSession === 'function';
  const [installedExpanded, setInstalledExpanded] = useState(
    savedPresentation?.browse.installedExpanded === true,
  );
  const marketplaceSourcesAccess = useMarketplaceSourcesAccess();
  const marketplaceSourcesAvailable = marketplaceSourcesAccess.client !== null;
  const typeTabs = useMemo(
    () =>
      discoveryEnabled
        ? customizeDiscoveryTabs(true)
        : marketplaceTypeTabs({
            agents: true,
            sources: marketplaceSourcesAvailable,
          }),
    [discoveryEnabled, marketplaceSourcesAvailable],
  );
  // The Marketplaces tab (CAN-4262) is navigation state, not a catalog kind:
  // it swaps the catalog for the shared source list and loads nothing else.
  const showingSources =
    kindFilter === 'sources' && marketplaceSourcesAvailable;
  const sourcesVisible = showingSources && selectedEntryId === null;
  const marketplaceSources = useMarketplaceSources(marketplaceSourcesAccess, {
    enabled: showingSources,
  });
  const [sourceBulkState, setSourceBulkState] = useState({
    running: false,
    cancelling: false,
    done: 0,
    total: 0,
  });
  const sourceRequestGeneration = useRef(0);
  const [pendingSourcePlugin, setPendingSourcePlugin] = useState<{
    sourceId: string;
    pluginKey: string;
    generation: number;
  } | null>(null);
  const [sourceNavigationError, setSourceNavigationError] = useState<
    string | null
  >(null);
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(
    savedPresentation?.source?.sourceId ?? null,
  );
  const [sourcePluginFilters, setSourcePluginFilters] =
    useState<MarketplaceSourcePluginFilters>(
      savedPresentation?.source?.filters ??
        EMPTY_MARKETPLACE_SOURCE_PLUGIN_FILTERS,
    );
  const openMarketplaceSource = useCallback((sourceId: string): void => {
    setSourcePluginFilters(EMPTY_MARKETPLACE_SOURCE_PLUGIN_FILTERS);
    setSourceNavigationError(null);
    setPendingSourcePlugin(null);
    setSelectedSourceId(sourceId);
  }, []);
  const closeMarketplaceSource = useCallback((): void => {
    setSelectedSourceId(null);
    setPendingSourcePlugin(null);
    setSourceNavigationError(null);
  }, []);
  const sourceDetailOpen = sourcesVisible && selectedSourceId !== null;
  const selectedSource =
    selectedSourceId !== null
      ? marketplaceSources.sources?.find(
          (source) => source.id === selectedSourceId,
        )
      : undefined;
  const marketplaceSourceRemoveConfirmation = useCallback(
    (source: MarketplaceSource) => ({
      title: (
        <>
          Remove <span className="ph-mask">{source.name}</span>?
        </>
      ),
      message: formatMarketplaceRemoveBodyCopy(
        marketplaceSourceValidProviders(source),
      ),
    }),
    [],
  );
  // Local agents (CAN-4266): the page hosts their dialogs; a pending editor
  // request waits here until the inventory can resolve it.
  const [agentDialog, setAgentDialog] = useState<AgentDialog | null>(null);
  const [pendingAgentEditId, setPendingAgentEditId] = useState<string | null>(
    null,
  );
  const selectedLocalAgentId =
    selectedEntryId === null ? null : localAgentIdFromEntryId(selectedEntryId);
  // New Customize's type is a filter over one list: every type stays loaded,
  // so picking one re-reads nothing. The old type tabs each loaded their own.
  const inventoryKind =
    discoveryEnabled && kindFilter !== 'workflow' && kindFilter !== 'sources'
      ? null
      : kindFilter;
  const curatedEnabled = inventoryKind === null || inventoryKind === 'workflow';
  const capabilityInventory = useCapabilityMarketplaceInventory(deferredQuery, {
    category: category ?? undefined,
    curatedEnabled,
    completeSharedCatalogs:
      ownershipAvailable &&
      (inventoryKind === null ||
        inventoryKind === 'skill' ||
        inventoryKind === 'collection'),
    // Automations list on the All and Automations tabs only, so their catalog
    // stays unloaded everywhere else. "Shared by me" lists no curated rows.
    curatedAutomationsEnabled:
      inventoryKind === null || inventoryKind === 'workflow',
    ownedAutomationSharesEnabled:
      ownershipAvailable &&
      (inventoryKind === null || inventoryKind === 'workflow'),
    // Shared agents and plugin references load only where they list.
    sharedAgentsEnabled: inventoryKind === null || inventoryKind === 'agent',
    ownedAgentSharesEnabled:
      ownershipAvailable &&
      (inventoryKind === null || inventoryKind === 'agent'),
    // Local agents also load for an open agent detail or a pending editor,
    // so a deep link resolves whichever tab was selected before.
    localAgentsEnabled:
      inventoryKind === null ||
      inventoryKind === 'agent' ||
      selectedLocalAgentId !== null ||
      pendingAgentEditId !== null ||
      agentDialog !== null,
    // Shared plugins also load for an open plugin detail, so an installed
    // plugin's Shared by you finds the owner's share under any type filter
    // (CAN-4842), and for MCP servers, whose Shared by me lists the plugin
    // shares that match a listed server (CAN-4843).
    sharedPluginsEnabled:
      inventoryKind === null ||
      inventoryKind === 'plugin' ||
      inventoryKind === 'app' ||
      selectedEntryId?.startsWith('mkt:') === true ||
      selectedEntryId?.startsWith('curated:') === true ||
      selectedEntryId?.startsWith('plugin:shared:') === true,
    sharedBlueprintsEnabled:
      inventoryKind === null || inventoryKind === 'blueprint',
  });
  const [retainedDetail, setRetainedDetail] = useState<{
    /** The id the page was opened on; its row's id can change (CAN-9920). */
    openedId: string;
    entry: UnifiedPluginEntry;
    listingId: string;
  } | null>(null);
  // A rename saved from an open detail's edit overlay, applied on top of the
  // resolved entry so the breadcrumb tracks the fresh name even while the
  // inventory row is stale or (server-filtered) missing entirely.
  const [detailNameOverride, setDetailNameOverride] = useState<{
    id: string;
    name: string;
  } | null>(null);
  // `connect` is an Add a link or App Advisor opened, not the person's click.
  const [entryDetailIntent, setEntryDetailIntent] = useState<
    'view' | 'add' | 'connect'
  >('view');
  // Bumped by each entry-detail navigation so a repeat visit to the entry
  // already open remounts its detail on the default tab.
  const [entryDetailNonce, setEntryDetailNonce] = useState(0);
  /**
   * Entry ids behind the currently open detail: a related-item click swaps
   * the detail in place and pushes the previous entry here so its Back
   * affordance can restore it (CAN-2382).
   */
  const [entryDetailStack, setEntryDetailStack] = useState<string[]>(
    savedPresentation?.entry?.stack ?? [],
  );
  /**
   * Pipeline to reopen when the current detail was opened from a pipeline
   * editor's related-capability click (CAN-2382). Back on the detail
   * restores that editor instead of stranding the user on this page.
   */
  const [entryDetailPipelineReturn, setEntryDetailPipelineReturn] =
    useState<PipelineReturnTarget | null>(
      savedPresentation?.entry?.pipelineReturn ?? null,
    );
  /**
   * Whether the open detail page was reached from an installed list (the
   * Installed strip or the Installed section), so its breadcrumb keeps the
   * Installed level: `Customize > Installed > Skills > <name>` (CAN-3484).
   */
  const [entryDetailFromInstalled, setEntryDetailFromInstalled] = useState(
    savedPresentation?.entry?.fromInstalled === true,
  );
  /** Management section restored by the detail's Back control, when any. */
  const [entryDetailBrowseReturn, setEntryDetailBrowseReturn] =
    useState<CapabilityMarketplaceReturnTarget | null>(
      savedPresentation?.entry?.browseReturn ?? null,
    );
  /**
   * Installed skill opened by identity (the Installed Skills list or a deep
   * link), resolved by `selectedEntry` until the projection lists it.
   */
  const [installedSkillDetailEntry, setInstalledSkillDetailEntry] =
    useState<UnifiedPluginEntry | null>(null);
  /**
   * Shared skill a deep link read by id. The shared inventory is filtered by
   * the page's search, so it may not list the skill the link names.
   */
  const [linkedSharedSkill, setLinkedSharedSkill] =
    useState<SharedSkillSummary | null>(null);
  /**
   * Advance when a detail request starts or navigation changes. Only the
   * current request may open a detail after an asynchronous read.
   */
  const detailSelectionGeneration = useRef(0);
  /** Shared skill whose link read is in flight, consumed if the page closes. */
  const sharedSkillLinkInFlight = useRef<string | null>(null);
  /** Supporting file an installed skill's deep link opens its page on. */
  const [skillDetailFilePath, setSkillDetailFilePath] = useState<{
    entryId: string;
    filePath: string;
  } | null>(
    savedPresentation?.entry?.skillFilePath
      ? {
          entryId: savedPresentation.entry.id,
          filePath: savedPresentation.entry.skillFilePath,
        }
      : null,
  );
  /**
   * Installed custom skill whose edit page replaces its detail page
   * (CAN-3485): `Customize > Installed > Skills > <name> > Edit`. Keyed by
   * entry id, so moving to any other detail (a rename included) ends it.
   */
  const [mcpNavigation, setMcpNavigation] = useState<{
    entryId: string;
    target: PluginMcpNavigationTarget;
  } | null>(null);
  const [skillEditorEntryId, setSkillEditorEntryId] = useState<string | null>(
    null,
  );
  const searchInputRef = useRef<HTMLInputElement>(null);
  const categorySearchInputRef = useRef<HTMLInputElement>(null);
  const pageScrollRef = useRef<HTMLDivElement>(null);
  // Whether the page has scrolled past its top. The pinned titlebar draws its
  // bottom hairline only then: at rest the bar is just the window's top
  // inset, and a divider there would underline nothing.
  const [pageScrolled, setPageScrolled] = useState(false);
  useEffect(() => {
    const node = pageScrollRef.current;
    if (!node) return undefined;
    const update = (): void => {
      const next = node.scrollTop > 0;
      setPageScrolled((previous) => (previous === next ? previous : next));
    };
    update();
    node.addEventListener('scroll', update, { passive: true });
    return (): void => node.removeEventListener('scroll', update);
  }, []);
  const browseScrollTopRef = useRef(savedPresentation?.browseScrollTop ?? 0);
  const detailReturnScrollTopRef = useRef(
    savedPresentation?.detailReturnScrollTop ?? 0,
  );
  const pendingScrollTop = useRef<number | null>(
    savedPresentation?.scrollTop ?? null,
  );
  const detailPageEntryIdRef = useRef<string | null>(null);

  /**
   * Capture the browse scroll position synchronously in the opening event
   * handler: by the time any effect runs, the detail DOM has replaced the
   * browse content and the scroller has already clamped `scrollTop`.
   * Related-entry hops keep the original capture, so closing a chain of
   * details restores the pre-detail browse position.
   */
  const captureDetailReturnScrollTop = useCallback((): void => {
    if (detailPageEntryIdRef.current !== null) return;
    detailReturnScrollTopRef.current = pageScrollRef.current?.scrollTop ?? 0;
  }, []);
  // The Customize row clicked on the Customize home (QA, 2026-10-23): back
  // to All at the top, in place. From a detail, a source or the installed
  // view the page mounts fresh instead; the store sees an open category.
  useSidebarSectionRoot(
    desktopSectionRoot,
    selectedEntryId === null && !sourceDetailOpen && !installedExpanded,
    (): void => {
      setQuery('');
      setCategory(null);
      setKindFilter(null);
      // The status filter belongs to the tab being left (CAN-4838).
      setInstalledStatusFilter(null);
      scrollSectionToTop(pageScrollRef.current);
    },
  );
  const browseSectionId = useNavigationStore(
    (state) => state.pluginsBrowseSectionId,
  ) as PluginsDiscoverySectionId | null;
  const setBrowseSectionId = useNavigationStore(
    (state) => state.setPluginsBrowseSectionId,
  );
  const previousBrowseSectionIdRef = useRef<string | null>(browseSectionId);
  const [categoryQuery, setCategoryQuery] = useState(
    savedPresentation?.categoryQuery ?? '',
  );
  const deferredCategoryQuery = useDeferredValue(categoryQuery);
  const [installedStatusFilter, setInstalledStatusFilter] =
    useState<InstalledStatusFilterValue | null>(
      parseInstalledStatusFilter(
        savedPresentation?.browse.installedStatusFilter,
      ) ?? null,
    );
  // Held here, not in the list, so a row changed while filtered keeps its
  // place across an entry detail page, which unmounts the list (CAN-4838).
  const [installedStatusSnapshot, setInstalledStatusSnapshot] =
    useState<InstalledStatusSnapshot>(EMPTY_INSTALLED_STATUS_SNAPSHOT);

  // --- Dialog state (every dialog is an existing component) ---
  const [addMarketplaceOpen, setAddMarketplaceOpen] = useState(false);
  const [marketplaceInitialRepo, setMarketplaceInitialRepo] = useState('');
  const [mcpDialogOpen, setMcpDialogOpen] = useState(false);
  const [mcpEditServerId, setMcpEditServerId] = useState<string | null>(null);
  const [mcpEditAccount, setMcpEditAccount] =
    useState<AccountMcpConnection | null>(null);
  const [mcpRowError, setMcpRowError] = useState('');
  // The app-wide HTTP auth default routes every server that names no handler
  // of its own, so a kept Test result is keyed on it (CAN-7363). Settings
  // opens above this page, and its save reaches here as a preferences update.
  // It is null until the first read lands or fails: a Test whose key depends on
  // it waits, so no result is kept under a default that was not read.
  const [mcpAuthDefault, setMcpAuthDefault] =
    useState<McpHttpAuthHandler | null>(null);
  useEffect((): (() => void) => {
    let current = true;
    const apply = (preferences: PreferencesData): void =>
      setMcpAuthDefault(
        preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
      );
    const unsubscribe = subscribePreferencesUpdated((preferences): void => {
      // An update is newer than the first read, whichever settles last.
      current = false;
      apply(preferences);
    });
    void window.api
      .loadPreferences()
      .then((preferences): void => {
        if (current) apply(preferences);
      })
      .catch((error: unknown): void => {
        // Main falls back to the same default, so Test is never blocked.
        if (current) setMcpAuthDefault(DEFAULT_MCP_HTTP_AUTH_HANDLER);
        reportClientAppError(error);
      });
    return (): void => {
      current = false;
      unsubscribe();
    };
  }, []);
  // The row Test and Connect decisions' scope generation, status snapshot and
  // sign-in inventory: one hook, so the golden runs the same wiring.
  const {
    statuses: mcpStatuses,
    refreshStatuses: refreshMcpStatuses,
    rowMcp,
    readiness: mcpRowReadiness,
    connectReadiness: mcpRowConnectReadiness,
    readError: mcpRowReadError,
    latestReadiness: latestMcpRowReadiness,
  } = useMcpRowReadiness({
    servers,
    authDefault: mcpAuthDefault,
    listStatus: listMcpStatuses,
    setBannerError: setMcpRowError,
  });
  const curatedRowSignIn = useCuratedMcpRowSignIn(
    servers,
    rowMcp.servers,
    mcpAuthDefault,
  );
  const [addSkillsOpen, setAddSkillsOpen] = useState(false);
  const [createSkillOpen, setCreateSkillOpen] = useState(false);
  const [collectionEditor, setCollectionEditor] = useState<{
    id: string | null;
    context: string;
  } | null>(null);
  const createCollectionOpen = collectionEditor !== null;
  const [collectionActionError, setCollectionActionError] = useState('');
  const collectionMutations = useRef(new Set<string>());
  const collectionCopyReconciliation = useRef(new Set<string>());
  const [pluginShareTarget, setPluginShareTarget] =
    useState<PluginShareTarget | null>(null);
  const shareAction = useShareAction();
  const { shareGateModal } = shareAction;
  const shareScopingContext = useSidebarScopingContext();

  useEffect(() => {
    if (!canAddMarketplace) setAddMarketplaceOpen(false);
  }, [canAddMarketplace]);
  const closePageOwnedDialogs = useCallback(
    (preserveBrowse = false): void => {
      sourceRequestGeneration.current += 1;
      detailSelectionGeneration.current += 1;
      setSelectedEntryId(null);
      setSelectedSourceId(null);
      setPendingSourcePlugin(null);
      setSourceNavigationError(null);
      setFocusSection(null);
      setEntryDetailIntent('view');
      setEntryDetailStack([]);
      setEntryDetailPipelineReturn(null);
      setEntryDetailFromInstalled(false);
      setEntryDetailBrowseReturn(null);
      setSkillDetailFilePath(null);
      setInstalledSkillDetailEntry(null);
      setLinkedSharedSkill(null);
      setSkillEditorEntryId(null);
      setAddMarketplaceOpen(false);
      setMarketplaceInitialRepo('');
      setMcpDialogOpen(false);
      setMcpEditServerId(null);
      setMcpEditAccount(null);
      setAddSkillsOpen(false);
      setCreateSkillOpen(false);
      setCollectionEditor(null);
      setAgentDialog(null);
      setPendingAgentEditId(null);
      if (!preserveBrowse) {
        setBrowseSectionId(null);
        setCategoryQuery('');
      }
    },
    [setBrowseSectionId],
  );

  const marketplaces = useMemo(
    () => cache?.marketplaces ?? [],
    [cache?.marketplaces],
  );

  const {
    results: providerConnectors,
    loading: providerConnectorsLoading,
    refresh: refreshProviderConnectors,
  } = useProviderConnectors({
    // The third call site. Same gate the picker uses: with no advertised
    // connector nothing can join the read, so the Claude CLI spawn and the
    // Codex cache parse would be paid for a discarded result.
    enabled: curatedMcpServers.some(advertisesProviderConnector),
  });

  // Customize › Workflows rows run, toggle, edit and delete through the same
  // stores and commands as the Workflows page (CAN-4845).
  const { workflowActions, pipelineLastRuns, dispatchPipelineModal } =
    useCustomizeWorkflowActions({
      pipelines: capabilityInventory.pipelines,
      activities: capabilityInventory.automationActivities,
      refreshPipelines: capabilityInventory.refreshPipelines,
      deletePipeline: capabilityInventory.deletePipeline,
      deleteSharedPipeline: capabilityInventory.deleteSharedPipeline,
    });
  const automationUpdate = useAutomationUpdateSource();

  const publisherSkills = usePublisherSkills();
  const { personalOrganizationId } = useResourceContext();
  // A shared copy's row shows Update available from the same source read as
  // its detail (CAN-5309); unresolved sources leave the hash out.
  const shareSourceHashes = useInstalledShareSourceHashes(
    skills,
    capabilityInventory.skillCloudAccount,
  );
  const installedSkills = useMemo(
    () =>
      shareSourceHashes.size === 0
        ? skills
        : skills.map((skill) => {
            const remoteId = skill.installedFromShare?.remoteId;
            const sourceContentHash =
              remoteId === undefined
                ? undefined
                : shareSourceHashes.get(remoteId);
            return sourceContentHash === undefined
              ? skill
              : { ...skill, sourceContentHash };
          }),
    [skills, shareSourceHashes],
  );
  const installedStatuses = useDesktopInstalledItemStatuses();
  const offeredHarnesses = useOfferedPluginHarnesses();
  const canAddOfficialCodex = capabilities.officialCodexPluginAdd === true;
  const splitSearchMcp =
    discoveryEnabled && kindFilter === null && deferredQuery.trim() !== '';
  const foldSingleKeyPlugins = customizeFoldsSingleKeyPlugins({
    discovery: discoveryEnabled,
    tab: kindFilter ?? 'all',
    query: deferredQuery,
  });
  // A Collection installed from someone else's public link is never in the
  // shared list: read its link once per open to offer Update (CAN-10145).
  const loadPublicCollectionShare = useCallback(
    async (remoteId: string): Promise<unknown> => {
      const response = await window.api.deepLinkResolveShare({
        entity: 'collection',
        externalId: remoteId,
      });
      return response.ok ? response.snapshot : null;
    },
    [],
  );
  const publicCollectionShares = usePublicCollectionShareFreshness(
    capabilityInventory.localCollections,
    loadPublicCollectionShare,
  );
  const entries = useMemo(
    () =>
      buildUnifiedPluginEntries({
        personalOrganizationId,
        viewerId: capabilityInventory.viewerId,
        retainAutomationCatalogEntries: true,
        retainProviderListings: true,
        publisherSkills: publisherSkills.skills,
        curatedPlugins: curatedCatalogFromMarketplaces(marketplaces),
        marketplaces: projectDesktopMarketplaceInventory(
          marketplaces,
          installedStatuses.state,
          // New Customize: harness rows for the tile chips.
          discoveryEnabled ? offeredHarnesses : undefined,
          canAddOfficialCodex,
        ),
        installedSkills,
        mcpServers: pickerServers,
        mcpStatuses,
        curatedMcpServers,
        // Desktop's integration detail can still install the folded plugin
        // (REG-3033) wherever New Customize keeps no separate plugin row.
        foldSingleKeyPlugins,
        customizeAllSearch: splitSearchMcp,
        providerConnectors: providerConnectors ?? [],
        pipelines: capabilityInventory.pipelines,
        // An automation's own pipeline lists under it (CAN-4551).
        ownedPipelineIds: new Set(
          capabilityInventory.automationActivities.flatMap((activity) =>
            activity.ownedPipeline ? [activity.ownedPipeline.pipelineId] : [],
          ),
        ),
        pipelineLastRuns,
        curatedPipelines: capabilityInventory.curated?.rows,
        localCollections: capabilityInventory.localCollections,
        sharedSkills: capabilityInventory.sharedSkills,
        sharedCollections: capabilityInventory.sharedCollections,
        publicCollectionShares,
        localAutomations: capabilityInventory.localAutomations,
        sharedAutomations: capabilityInventory.sharedAutomations,
        curatedAutomations: capabilityInventory.curatedAutomations.rows,
        // An owned share keeps its shared row, folded into its local copy, so
        // "Shared by me" and direct links still resolve it.
        localAgents: capabilityInventory.localAgents,
        sharedAgents: capabilityInventory.sharedAgents,
        sharedPlugins: capabilityInventory.sharedPlugins,
        sharedBlueprints: capabilityInventory.sharedBlueprints,
      }).map(skillUpdates.project),
    [
      personalOrganizationId,
      marketplaces,
      installedStatuses.state,
      discoveryEnabled,
      splitSearchMcp,
      foldSingleKeyPlugins,
      offeredHarnesses,
      canAddOfficialCodex,
      publisherSkills.skills,
      installedSkills,
      pickerServers,
      mcpStatuses,
      curatedMcpServers,
      providerConnectors,
      capabilityInventory.pipelines,
      capabilityInventory.automationActivities,
      pipelineLastRuns,
      capabilityInventory.curated?.rows,
      capabilityInventory.localCollections,
      capabilityInventory.sharedSkills,
      capabilityInventory.sharedCollections,
      publicCollectionShares,
      capabilityInventory.localAutomations,
      capabilityInventory.sharedAutomations,
      capabilityInventory.curatedAutomations.rows,
      capabilityInventory.localAgents,
      capabilityInventory.sharedAgents,
      capabilityInventory.sharedPlugins,
      capabilityInventory.sharedBlueprints,
      capabilityInventory.viewerId,
      skillUpdates.project,
    ],
  );
  // What organizations pushed to this computer's projects joins the list.
  const listedEntries = useOrganizationProvidedEntries(entries);
  const listingIds = useMemo(
    () => recordedListingIds(marketplaces),
    [marketplaces],
  );
  // New Customize (CAN-6817): offer to add existing installs to harnesses
  // set up after they were added.
  const harnessCatchUp = useHarnessCatchUp({
    enabled: discoveryEnabled,
    entries,
    reloadPlugins: reloadMarketplaces,
    reloadServers: refreshServers,
  });

  const linkedSharedSkillEntry = useMemo(
    () =>
      linkedSharedSkill
        ? (buildUnifiedPluginEntries({
            personalOrganizationId,
            viewerId: capabilityInventory.viewerId,
            curatedPlugins: [],
            marketplaces: [],
            installedSkills: [],
            mcpServers: [],
            mcpStatuses: [],
            curatedMcpServers: [],
            providerConnectors: [],
            sharedSkills: [linkedSharedSkill],
          }).find(
            (entry) => entry.id === `skill:shared:${linkedSharedSkill.id}`,
          ) ?? null)
        : null,
    [capabilityInventory.viewerId, linkedSharedSkill, personalOrganizationId],
  );
  // The detail reads its summary from this list; the inventory's copy wins
  // once the search lists the skill again.
  const detailSharedSkills = useMemo(
    () =>
      linkedSharedSkill &&
      !capabilityInventory.sharedSkills.some(
        (skill) => skill.id === linkedSharedSkill.id,
      )
        ? [...capabilityInventory.sharedSkills, linkedSharedSkill]
        : capabilityInventory.sharedSkills,
    [capabilityInventory.sharedSkills, linkedSharedSkill],
  );

  const collectionLocalRows = capabilityInventory.localCollections;
  const collectionSharedRows = capabilityInventory.sharedCollections;
  const refreshCollectionList = capabilityInventory.refreshLocalCollections;
  const refreshCollectionShares = capabilityInventory.refreshSharedCollections;
  const collectionContextKey = JSON.stringify([
    shareScopingContext,
    capabilityInventory.viewerId,
  ]);
  const collectionScope = useMemo(
    () => ({ key: collectionContextKey }),
    [collectionContextKey],
  );
  const collectionPending = useRef<typeof collectionScope | null>(null);
  const [pendingCollectionScope, setPendingCollectionScope] = useState<
    typeof collectionScope | null
  >(null);
  const [unknownCollectionCreates, setUnknownCollectionCreates] = useState<
    ReadonlySet<string>
  >(new Set());
  const canCreateCollection =
    pendingCollectionScope !== collectionScope &&
    !unknownCollectionCreates.has(collectionContextKey);
  const openCollectionCreate = useCallback((): void => {
    if (
      collectionPending.current !== collectionScope &&
      !unknownCollectionCreates.has(collectionContextKey)
    )
      setCollectionEditor({ id: null, context: collectionContextKey });
  }, [collectionScope, collectionContextKey, unknownCollectionCreates]);
  const currentCollectionContext = useRef(collectionScope);
  currentCollectionContext.current = collectionScope;
  useEffect(() => {
    setCollectionEditor(null);
    setCollectionActionError('');
  }, [collectionScope]);
  const collectionSummaryPorts = useMemo(
    () => ({
      contextKey: collectionContextKey,
      onRevisionMismatch: (): void => {
        void refreshCollectionShares();
        void refreshCollectionList();
      },
      refreshKey: JSON.stringify([
        collectionLocalRows,
        collectionSharedRows.map((share) => [share.id, share.contentHash]),
      ]),
      loadLocalMembers: (
        id: string,
      ): ReturnType<typeof window.collections.loadCollection> =>
        window.collections.loadCollection(id),
      loadSharedDocument: (
        id: string,
      ): ReturnType<typeof window.collections.getShared> =>
        window.collections.getShared(id),
    }),
    [
      refreshCollectionShares,
      refreshCollectionList,
      collectionContextKey,
      collectionLocalRows,
      collectionSharedRows,
    ],
  );
  const collectionSummaries = useCollectionUpdateSummaries(
    entries,
    collectionSummaryPorts,
  );

  // A collection installed from the share install review (CAN-3710) is listed
  // before its detail opens, even when this page was already mounted.
  const refreshLocalCollections = capabilityInventory.refreshLocalCollections;
  useEffect(() => {
    const handleCollectionsChanged = (): void => {
      void refreshLocalCollections();
    };
    window.addEventListener(
      COLLECTIONS_CHANGED_EVENT,
      handleCollectionsChanged,
    );
    return (): void => {
      window.removeEventListener(
        COLLECTIONS_CHANGED_EVENT,
        handleCollectionsChanged,
      );
    };
  }, [refreshLocalCollections]);

  // The user's own skills, pipelines, automations and collections share
  // through the dialogs their own pages use.
  const ownedShare = useMarketplaceOwnedShare({
    shareAction,
    onOpenAccountSettings: onOpenAccountSettings ?? noopOpenAccountSettings,
    onSharedSkillsChanged: (): void =>
      void capabilityInventory.refreshSharedSkills(),
    onSharedCollectionsChanged: (): void =>
      void capabilityInventory.refreshSharedCollections(),
    onPipelinesChanged: (): void => void capabilityInventory.refreshPipelines(),
    onLocalAgentsChanged: (): void =>
      void capabilityInventory.refreshLocalAgents(),
    onSharedAgentsChanged: capabilityInventory.refreshSharedAgents,
  });
  const { canShare: canShareOwned, share: shareOwned } = ownedShare;
  // CAN-3704: one resolver per inventory snapshot. Every plugin, MCP and
  // skill entry resolves to a target or a blocked reason, installed or not;
  // the card, the detail and the click all read the same result.
  const resolveEntryShare = useMemo(
    () =>
      createMarketplaceEntryShareResolver({
        marketplaces,
        skills,
        sharedSkills: detailSharedSkills,
        sharedPlugins: capabilityInventory.sharedPlugins,
        localCollections: capabilityInventory.localCollections,
        pipelines: capabilityInventory.pipelines,
        automationActivities: capabilityInventory.automationActivities,
        localAgents: capabilityInventory.localAgentDefinitions,
        context: shareScopingContext,
      }),
    [
      capabilityInventory.automationActivities,
      capabilityInventory.localAgentDefinitions,
      capabilityInventory.localCollections,
      capabilityInventory.pipelines,
      capabilityInventory.sharedPlugins,
      detailSharedSkills,
      marketplaces,
      shareScopingContext,
      skills,
    ],
  );
  const canShareResolution = useCallback(
    (resolution: MarketplaceShareResolution | null): boolean =>
      resolution?.status !== 'shareable' ||
      (resolution.activation.kind === 'plugin'
        ? shareAction.canShare('plugin')
        : canShareOwned(resolution.activation.target.kind)),
    [canShareOwned, shareAction],
  );
  const entryShareStates = useMemo(() => {
    const states = new Map<string, MarketplaceEntryShareState>();
    // A linked shared skill the search hides still needs its detail's share
    // state; it never joins the browse list.
    const shareEntries =
      linkedSharedSkillEntry &&
      !entries.some((entry) => entry.id === linkedSharedSkillEntry.id)
        ? [...entries, linkedSharedSkillEntry]
        : entries;
    for (const entry of shareEntries) {
      const resolution = resolveEntryShare(entry);
      if (!canShareResolution(resolution)) continue;
      const state = marketplaceEntryShareState(entry, resolution);
      if (state) states.set(entry.id, state);
    }
    return states;
  }, [canShareResolution, entries, linkedSharedSkillEntry, resolveEntryShare]);

  // A newer click or unmount cancels an in-flight share. An inventory
  // snapshot that changes mid-click (opening a detail page refreshes one)
  // does not: the click proceeds only if the newest snapshot still resolves
  // the entry as shareable, so it fails closed without being dropped.
  const shareRequest = useRef(0);
  const shareSnapshot = useRef(0);
  const latestEntryShareable = useRef<(entry: UnifiedPluginEntry) => boolean>(
    () => false,
  );
  useEffect(() => {
    shareSnapshot.current += 1;
    latestEntryShareable.current = (entry): boolean => {
      const latest = resolveEntryShare(entry);
      return latest?.status === 'shareable' && canShareResolution(latest);
    };
  }, [canShareResolution, resolveEntryShare]);
  useEffect(
    () => (): void => {
      shareRequest.current += 1;
    },
    [],
  );
  const handleShareEntry = useCallback(
    (entry: UnifiedPluginEntry): void => {
      const current = resolveEntryShare(entry);
      if (current?.status !== 'shareable' || !canShareResolution(current))
        return;
      const sequence = ++shareRequest.current;
      const snapshot = shareSnapshot.current;
      void refreshMarketplaceEntryShareResolution(entry, {
        marketplaces,
        skills,
        sharedSkills: detailSharedSkills,
        sharedPlugins: capabilityInventory.sharedPlugins,
        localCollections: capabilityInventory.localCollections,
        pipelines: capabilityInventory.pipelines,
        automationActivities: capabilityInventory.automationActivities,
        localAgents: capabilityInventory.localAgentDefinitions,
        context: shareScopingContext,
      }).then((resolution) => {
        if (
          sequence !== shareRequest.current ||
          (snapshot !== shareSnapshot.current &&
            !latestEntryShareable.current(entry)) ||
          resolution?.status !== 'shareable' ||
          !canShareResolution(resolution)
        )
          return;
        const { activation } = resolution;
        if (activation.kind === 'owned') {
          shareOwned(activation.target);
          return;
        }
        shareAction.share('plugin', () =>
          setPluginShareTarget(activation.target),
        );
      });
    },
    [
      canShareResolution,
      capabilityInventory,
      detailSharedSkills,
      marketplaces,
      resolveEntryShare,
      shareAction,
      shareOwned,
      shareScopingContext,
      skills,
    ],
  );

  // Membership is determined before section-specific filters.
  const visibleEntries = useMemo(
    () =>
      entries.filter((entry) =>
        marketplaceEntryInTab(entry, kindFilter ?? 'all'),
      ),
    [entries, kindFilter],
  );

  const categories = useMemo(
    () => collectEntryCategories(visibleEntries),
    [visibleEntries],
  );

  // Category chips can outlive the entries that produced them (a marketplace
  // removal, a catalog refresh); drop a filter that no longer matches anything.
  useEffect(() => {
    if (
      category !== null &&
      !categories.includes(category) &&
      !capabilityInventory.curated?.loading &&
      !capabilityInventory.curated?.nextCursor &&
      !capabilityInventory.curated?.error
    ) {
      setCategory(null);
    }
  }, [
    categories,
    category,
    capabilityInventory.curated?.loading,
    capabilityInventory.curated?.nextCursor,
    capabilityInventory.curated?.error,
  ]);

  const searchActive = deferredQuery.trim() !== '';
  const activeTypeTab: CapabilityMarketplaceTabId = kindFilter ?? 'all';
  const activeCatalogTab: MarketplaceCatalogTabId =
    activeTypeTab === 'sources' ? 'all' : activeTypeTab;
  const results = useMemo(
    () => searchUnifiedEntries(visibleEntries, deferredQuery, category),
    [visibleEntries, deferredQuery, category],
  );

  // Suggested follows Getting Started's role shortlist: resolved against the
  // whole catalog (installed or not) so the role/fallback choice is stable,
  // then stripped of anything already installed from any source.
  const suggestedNames = useMemo(() => {
    if (savedRoles === undefined) return [];
    const catalogKeys = new Set<string>();
    const installedKeys = new Set<string>();
    for (const entry of entries) {
      if (entry.kind !== 'plugin') continue;
      const key = marketplaceBrowseNameKey(entry.name);
      catalogKeys.add(key);
      if (entry.state !== 'available') installedKeys.add(key);
    }
    const inCatalog = ROLE_RECOMMENDATION_NAMES.filter((name) =>
      catalogKeys.has(marketplaceBrowseNameKey(name)),
    );
    return resolveRolePluginRecommendations(
      savedRoles,
      inCatalog,
      inCatalog.filter((name) =>
        installedKeys.has(marketplaceBrowseNameKey(name)),
      ),
    );
  }, [entries, savedRoles]);

  const [installedStatusError, setInstalledStatusError] = useState<
    string | null
  >(null);
  // Outlives the detail page a deletion closes, and this page too: leaving
  // Customize and coming back keeps the way to Repair (CAN-7362).
  const mcpDeleteCleanup = useMcpDeleteCleanupNotice(
    sourceClient,
    installedStatuses.state,
  );
  const entryStatusStates = useMemo(
    () => installedEntryStatusStates(entries, installedStatuses.state),
    [entries, installedStatuses.state],
  );
  const browseGroups = useMemo(
    () =>
      buildMarketplaceBrowseGroups(results, {
        suggestedNames,
        installedStatusStates: entryStatusStates,
      }),
    [entryStatusStates, results, suggestedNames],
  );

  const activeBrowseGroup = useMemo(
    () => browseGroups.find((group) => group.id === browseSectionId) ?? null,
    [browseGroups, browseSectionId],
  );

  useEffect(() => {
    const previousSectionId = previousBrowseSectionIdRef.current;
    previousBrowseSectionIdRef.current = browseSectionId;
    if (previousSectionId === null && browseSectionId !== null) {
      if (pageScrollRef.current) pageScrollRef.current.scrollTop = 0;
    } else if (previousSectionId !== null && browseSectionId === null) {
      if (pageScrollRef.current) {
        pageScrollRef.current.scrollTop = browseScrollTopRef.current;
      }
    }
  }, [browseSectionId]);

  const openBrowseGroup = useCallback(
    (sectionId: PluginsDiscoverySectionId): void => {
      browseScrollTopRef.current = pageScrollRef.current?.scrollTop ?? 0;
      setCategoryQuery('');
      setBrowseSectionId(sectionId);
    },
    [setBrowseSectionId],
  );

  const closeBrowseGroup = useCallback((): void => {
    setBrowseSectionId(null);
    setCategoryQuery('');
  }, [setBrowseSectionId]);

  const categoryPageEntries = useMemo(
    () =>
      activeBrowseGroup
        ? marketplaceCategoryPageEntries(
            activeBrowseGroup,
            deferredCategoryQuery,
          )
        : [],
    [activeBrowseGroup, deferredCategoryQuery],
  );

  // Manual refresh for the Pipelines tab, the one tab whose content does not
  // stay current by itself: the curated catalog is served from a saved copy
  // that only a forced refresh replaces. The other inventories load with the
  // page and stay current through their mutation callbacks or existing change,
  // focus, and account events. The ref swallows a second click that lands
  // before the disabled state renders.
  const refreshPipelineLists = capabilityInventory.refreshPipelines;
  const curatedPipelineRefreshRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    curatedPipelineRefreshRef.current = curatedEnabled
      ? capabilityInventory.curated?.onRefresh
      : undefined;
  });
  const pipelinesRefreshInFlightRef = useRef(false);
  const [pipelinesRefreshing, setPipelinesRefreshing] = useState(false);
  const pipelinesRefreshBusy =
    pipelinesRefreshing ||
    (curatedEnabled && capabilityInventory.curated?.loading === true);
  const handleRefreshPipelines = useCallback((): void => {
    if (pipelinesRefreshInFlightRef.current) return;
    pipelinesRefreshInFlightRef.current = true;
    setPipelinesRefreshing(true);
    curatedPipelineRefreshRef.current?.();
    void (async (): Promise<void> => {
      try {
        await refreshPipelineLists();
      } finally {
        pipelinesRefreshInFlightRef.current = false;
        setPipelinesRefreshing(false);
      }
    })();
  }, [refreshPipelineLists]);

  // A removed row disappears once its inventory re-reads (CAN-4840).
  const refreshAfterRemoval = useCallback(
    (entry: UnifiedPluginEntry): void => {
      const ref = entry.ref;
      switch (ref.type) {
        case 'skill':
          void refreshSkills();
          return;
        case 'local-mcp':
        case 'curated-mcp':
        case 'mcp-server':
          void refreshServers();
          return;
        case 'local-collection':
          void refreshLocalCollections();
          return;
        case 'marketplace-plugin':
        case 'curated-plugin':
          void reloadMarketplaces();
          return;
        // These rows never carry an installed-items status, so they offer no
        // removal from the row menu. A plugin-bundled skill follows its plugin
        // (CAN-4844).
        case 'plugin-skill':
        case 'public-share':
        case 'curated-pipeline':
        case 'provider-connector':
        case 'pipeline':
        case 'local-agent':
        case 'automation':
        case 'curated-automation':
        case 'shared-skill':
        case 'shared-collection':
        case 'shared-agent':
        case 'shared-plugin':
        case 'shared-blueprint':
        case 'shared-automation':
          return;
        default: {
          const unhandled: never = ref;
          return unhandled;
        }
      }
    },
    [
      refreshSkills,
      refreshServers,
      refreshLocalCollections,
      reloadMarketplaces,
    ],
  );
  const entryStatus: NonNullable<CustomizeTabSectionsProps['entryStatus']> =
    useMemo(
      () => ({
        states: entryStatusStates,
        pendingKeys: installedStatuses.pendingKeys,
        onSetStatus: installedStatuses.setStatus,
        onError: setInstalledStatusError,
        // A row confirmation, with the copies it captured, belongs to the
        // source it opened under: a project or account switch closes it, and
        // no removal is offered while the source is changing (CAN-9864).
        ...(installedStatuses.sourceKey !== null
          ? {
              onUninstall: installedStatuses.uninstall,
              removalScope: installedStatuses.sourceKey,
            }
          : {}),
        onUninstalled: refreshAfterRemoval,
        // The row's confirmation lists the linked copies it removes from
        // this snapshot, as the detail page does (CAN-9864).
        snapshot: installedStatuses.state,
        onWarning: (message: string): void => addToast(message, 'warning'),
      }),
      [
        entryStatusStates,
        installedStatuses.pendingKeys,
        installedStatuses.setStatus,
        installedStatuses.uninstall,
        installedStatuses.sourceKey,
        installedStatuses.state,
        refreshAfterRemoval,
      ],
    );
  const {
    removeSharedResource,
    refreshSharedSkills,
    refreshSharedCollections,
  } = capabilityInventory;
  // The owner's Unshare in a Shared by me row menu, with the same
  // follow-up as the shared detail's Unshare minus closing a detail.
  const renderRowUnshare = useCallback(
    (
      entry: UnifiedPluginEntry,
      renderRow: (item: CustomizeRowMenuItem) => ReactNode,
    ): ReactNode => {
      const share = rowUnshareTarget(entry, {
        sharedSkills: capabilityInventory.sharedSkills,
        sharedCollections: capabilityInventory.sharedCollections,
        sharedAgents: capabilityInventory.sharedAgents,
        sharedPlugins: capabilityInventory.sharedPlugins,
      });
      if (share?.canDelete !== true) return null;
      const { kind, shareId, name } = share;
      return (
        <MarketplaceUnshareAction
          key={`${kind}:${shareId}`}
          renderTrigger={(unshare) =>
            renderRow({ ...unshare.item, label: 'Unshare…' })
          }
          kind={kind}
          name={name}
          ownerName={unshareOwnerName(share.owner)}
          onUnshare={() => unshareMarketplaceResource(kind, shareId)}
          onUnshared={(): void => {
            removeSharedResource(kind, shareId);
            followMarketplaceUnshare(kind, name, {
              sharedSkills: refreshSharedSkills,
              sharedCollections: refreshSharedCollections,
            });
          }}
          dataTestId={`customize-row-unshare-${entry.id}`}
        />
      );
    },
    [
      capabilityInventory.sharedSkills,
      capabilityInventory.sharedCollections,
      capabilityInventory.sharedAgents,
      capabilityInventory.sharedPlugins,
      removeSharedResource,
      refreshSharedSkills,
      refreshSharedCollections,
    ],
  );
  // Existing shares list whether or not this viewer can create one now.
  const mcpSharedEntryIds = useMemo(
    () =>
      activeCatalogTab === 'app'
        ? mcpSharedPluginEntryIds(
            entries,
            capabilityInventory.sharedPlugins,
            (entry) => pluginShareRefKey(resolveEntryShare(entry)),
          )
        : undefined,
    [
      activeCatalogTab,
      entries,
      capabilityInventory.sharedPlugins,
      resolveEntryShare,
    ],
  );
  const sectionModel = useMemo(
    () =>
      buildCustomizeTabModel({
        tab: activeCatalogTab,
        entries,
        query: deferredQuery,
        installedInventory: capabilityInventory.installedInventory,
        ownershipAvailable:
          ownershipAvailable && !!capabilityInventory.viewerId,
        supportedUpdateKinds: CUSTOMIZE_SUPPORTED_UPDATE_KINDS,
        pipelineFilters,
        pipelineCategory: category,
        suggestedNames,
        agentsAvailable: true,
        projectTemplatesAvailable: true,
        mcpSharedEntryIds,
        ...(discoveryEnabled ? { discoveryFilters } : {}),
        ...(discoveryEnabled && sharedWithMeActive
          ? { sharedWithMeOnly: true }
          : {}),
        ...(discoveryEnabled ? { defaultHarness } : {}),
      }),
    [
      defaultHarness,
      discoveryEnabled,
      discoveryFilters,
      sharedWithMeActive,
      activeCatalogTab,
      entries,
      deferredQuery,
      capabilityInventory.installedInventory,
      ownershipAvailable,
      capabilityInventory.viewerId,
      pipelineFilters,
      category,
      suggestedNames,
      mcpSharedEntryIds,
    ],
  );
  const resultCount = sectionModel.resultCount;
  const categorySearchActive = deferredCategoryQuery.trim() !== '';
  const reportedSearchActive = activeBrowseGroup
    ? categorySearchActive
    : searchActive;
  const reportedResultCount = activeBrowseGroup
    ? categoryPageEntries.length
    : resultCount;
  // Never report the search text — only whether a search is active and how
  // many rows it produced.
  useCurrentUiStateReporter(
    'plugins.page',
    useMemo(
      () => ({
        view: 'discovery',
        customizeTab: kindFilter ?? 'all',
        installedStatusFilter,
        installedExpanded,
        searchActive: reportedSearchActive,
        resultCount: reportedResultCount,
        selectedEntryId,
        detailHistoryDepth: entryDetailStack.length,
        detailBackTarget:
          entryDetailStack.length > 0
            ? 'entry'
            : entryDetailPipelineReturn
              ? 'pipeline'
              : null,
        // The create-mode collection editor is page-owned modal state, so
        // App Advisor sees it like every other dialog this page can open.
        createCollectionOpen,
        // A custom skill's edit page replaces its detail (CAN-3485).
        skillEditorOpen:
          selectedEntryId !== null && skillEditorEntryId === selectedEntryId,
        // Local agent dialogs the page hosts (CAN-4266); ids only, never the
        // agent's instructions or plugin configuration.
        agentDialog: agentDialog?.mode ?? null,
        agentDialogAgentId:
          agentDialog && agentDialog.mode !== 'create'
            ? agentDialog.agentId
            : null,
      }),
      [
        agentDialog,
        kindFilter,
        installedStatusFilter,
        installedExpanded,
        reportedSearchActive,
        reportedResultCount,
        selectedEntryId,
        entryDetailStack.length,
        entryDetailPipelineReturn,
        createCollectionOpen,
        skillEditorEntryId,
      ],
    ),
  );

  // App Advisor sees the Marketplaces tab beside the legacy snapshot keys.
  const reportedSources = marketplaceSources.sources;
  useCurrentUiStateReporter(
    sourcesVisible ? 'plugins.marketplaceSources' : null,
    useMemo(
      () => ({
        sourceCount: reportedSources?.length ?? null,
        invalidCount:
          reportedSources?.filter((source) => source.status.state === 'invalid')
            .length ?? null,
        loading: marketplaceSources.loading,
        refreshing: marketplaceSources.refreshing,
        listError: marketplaceSources.listError !== null,
        selectedSourceId,
        filters:
          selectedSourceId === null
            ? null
            : {
                searchActive: sourcePluginFilters.query.trim() !== '',
                categoryActive: sourcePluginFilters.category !== null,
                authorActive: sourcePluginFilters.author !== null,
              },
        busySourceIds: Object.keys(marketplaceSources.operations),
        bulkInstall: sourceBulkState,
      }),
      [
        marketplaceSources.listError,
        marketplaceSources.loading,
        marketplaceSources.operations,
        marketplaceSources.refreshing,
        reportedSources,
        selectedSourceId,
        sourcePluginFilters,
        sourceBulkState,
      ],
    ),
  );

  useEffect(() => {
    if (marketplaceSourcesAvailable) return;
    sourceRequestGeneration.current += 1;
    setPendingSourcePlugin(null);
    setSelectedSourceId(null);
  }, [marketplaceSourcesAvailable]);
  const settingsOpen = useNavigationStore((state) => state.settingsOpen);
  useEffect(() => {
    if (settingsOpen) setAddMarketplaceOpen(false);
  }, [settingsOpen]);

  const currentBrowseState = useMemo<CapabilityMarketplaceReturnTarget>(
    () => ({
      query,
      tab: kindFilter ?? 'all',
      ...(category ? { category } : {}),
      ...(installedStatusFilter ? { installedStatusFilter } : {}),
      installedExpanded,
      ...(pipelineFiltersActive(pipelineFilterValues)
        ? { pipelineFilters: pipelineFilterValues }
        : {}),
    }),
    [
      query,
      kindFilter,
      category,
      installedStatusFilter,
      installedExpanded,
      pipelineFilterValues,
    ],
  );
  const currentDetailReturn = useMemo<CapabilityMarketplaceReturnTarget>(
    () => ({
      ...currentBrowseState,
      ...(selectedSourceId
        ? {
            source: {
              sourceId: selectedSourceId,
              filters: sourcePluginFilters,
            },
          }
        : {}),
    }),
    [currentBrowseState, selectedSourceId, sourcePluginFilters],
  );
  // Row actions read the latest return destination without invalidating
  // every Browse row when only the search text changes.
  const currentDetailReturnRef = useRef(currentDetailReturn);
  useLayoutEffect(() => {
    currentDetailReturnRef.current = currentDetailReturn;
  }, [currentDetailReturn]);
  const applyBrowseDestination = useCallback(
    (destination: CapabilityMarketplaceReturnTarget): void => {
      if (destination.tab === 'sources' && !marketplaceSourcesAvailable) {
        setKindFilter(null);
        setSelectedSourceId(null);
        setPendingSourcePlugin(null);
        setSourceNavigationError('Marketplaces are not available right now.');
        return;
      }
      setQuery(destination.query);
      setCategory(destination.category ?? null);
      setKindFilter(destination.tab === 'all' ? null : destination.tab);
      setFocusSection(destination.focusSection ?? null);
      setInstalledStatusFilter(
        parseInstalledStatusFilter(destination.installedStatusFilter) ?? null,
      );
      setInstalledExpanded(destination.installedExpanded === true);
      setPipelineFilterValues(
        destination.pipelineFilters ?? DEFAULT_PIPELINE_FILTERS,
      );
      setSelectedSourceId(destination.source?.sourceId ?? null);
      if (destination.source)
        setSourcePluginFilters(destination.source.filters);
      if (destination.focusSection === 'recommended') {
        // The sidebar dot's click always ends at the Recommended section:
        // filters left on can't hide it, and no scroll position saved for
        // this page is restored over it.
        resetDiscovery();
        pendingScrollTop.current = null;
        detailReturnScrollTopRef.current = 0;
        if (pageScrollRef.current) pageScrollRef.current.scrollTop = 0;
      }
    },
    [marketplaceSourcesAvailable, resetDiscovery],
  );
  // Scrolling records the page offset for history, but one store write per
  // scroll event re-runs every navigation selector and rewrites the current
  // history entry. Keep the latest offset and write it once the scroll
  // settles, or when the page unmounts so Back/Forward still restore it.
  const pendingScrollTopRef = useRef<number | null>(null);
  const scrollWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const flushScrollTop = useCallback((): void => {
    if (scrollWriteTimerRef.current !== null) {
      clearTimeout(scrollWriteTimerRef.current);
      scrollWriteTimerRef.current = null;
    }
    const scrollTop = pendingScrollTopRef.current;
    pendingScrollTopRef.current = null;
    if (scrollTop === null) return;
    const navigation = useNavigationStore.getState();
    if (navigation.pluginsPresentation)
      navigation.setPluginsPresentation({
        ...navigation.pluginsPresentation,
        scrollTop,
      });
  }, []);
  useEffect(() => flushScrollTop, [flushScrollTop]);
  useEffect(() => {
    const location: PluginsPresentationLocation = {
      browse: currentBrowseState,
      scrollTop: pageScrollRef.current?.scrollTop ?? 0,
      browseScrollTop: browseScrollTopRef.current,
      detailReturnScrollTop: detailReturnScrollTopRef.current,
      categoryQuery,
      ...(selectedSourceId
        ? {
            source: {
              sourceId: selectedSourceId,
              filters: sourcePluginFilters,
            },
          }
        : {}),
      ...(selectedEntryId
        ? {
            entry: {
              id: selectedEntryId,
              stack: entryDetailStack,
              fromInstalled: entryDetailFromInstalled,
              ...(skillDetailFilePath?.entryId === selectedEntryId
                ? { skillFilePath: skillDetailFilePath.filePath }
                : {}),
              ...(entryDetailPipelineReturn
                ? { pipelineReturn: entryDetailPipelineReturn }
                : {}),
              ...(entryDetailBrowseReturn
                ? { browseReturn: entryDetailBrowseReturn }
                : {}),
            },
          }
        : {}),
    };
    useNavigationStore.getState().setPluginsPresentation(location);
  }, [
    currentBrowseState,
    selectedSourceId,
    sourcePluginFilters,
    selectedEntryId,
    entryDetailStack,
    entryDetailFromInstalled,
    entryDetailPipelineReturn,
    entryDetailBrowseReturn,
    skillDetailFilePath,
    categoryQuery,
  ]);

  const pendingPluginsNavigation = useNavigationStore(
    (state) => state.pendingPluginsNavigation,
  );
  const consumePluginsNavigation = useNavigationStore(
    (state) => state.consumePluginsNavigation,
  );
  useEffect(() => {
    if (!pendingPluginsNavigation) return;
    closePageOwnedDialogs(pendingPluginsNavigation.kind === 'restore');
    // A `switch` rather than an if/else chain so the union stays closed: a
    // new `PluginsNavigationIntent` kind must add its own case instead of
    // silently inheriting the discovery reset below.
    switch (pendingPluginsNavigation.kind) {
      case 'restore':
        if (
          pendingPluginsNavigation.location.browse.tab === 'sources' &&
          !marketplaceSourcesAvailable
        ) {
          applyBrowseDestination({ query: '', tab: 'all' });
          setSourceNavigationError('Marketplaces are not available right now.');
          break;
        }
        pendingScrollTop.current =
          pendingPluginsNavigation.location.scrollTop ?? 0;
        browseScrollTopRef.current =
          pendingPluginsNavigation.location.browseScrollTop ?? 0;
        detailReturnScrollTopRef.current =
          pendingPluginsNavigation.location.detailReturnScrollTop ?? 0;
        setSkillDetailFilePath(
          pendingPluginsNavigation.location.entry?.skillFilePath
            ? {
                entryId: pendingPluginsNavigation.location.entry.id,
                filePath: pendingPluginsNavigation.location.entry.skillFilePath,
              }
            : null,
        );
        setCategoryQuery(pendingPluginsNavigation.location.categoryQuery ?? '');
        applyBrowseDestination(pendingPluginsNavigation.location.browse);
        setSelectedSourceId(
          pendingPluginsNavigation.location.source?.sourceId ?? null,
        );
        setSourcePluginFilters(
          pendingPluginsNavigation.location.source?.filters ??
            EMPTY_MARKETPLACE_SOURCE_PLUGIN_FILTERS,
        );
        setSelectedEntryId(pendingPluginsNavigation.location.entry?.id ?? null);
        setEntryDetailStack(
          pendingPluginsNavigation.location.entry?.stack ?? [],
        );
        setEntryDetailFromInstalled(
          pendingPluginsNavigation.location.entry?.fromInstalled === true,
        );
        setEntryDetailPipelineReturn(
          pendingPluginsNavigation.location.entry?.pipelineReturn ?? null,
        );
        setEntryDetailBrowseReturn(
          pendingPluginsNavigation.location.entry?.browseReturn ?? null,
        );
        break;
      case 'management':
        // A fresh visit, even to the filter already applied; a restore keeps
        // the snapshot so Back from an entry detail keeps its rows.
        setInstalledStatusSnapshot(EMPTY_INSTALLED_STATUS_SNAPSHOT);
        applyBrowseDestination(
          marketplaceManagementDestination(
            pendingPluginsNavigation.section,
            pendingPluginsNavigation.statusFilter,
          ),
        );
        break;
      case 'marketplace-source':
        if (!marketplaceSourcesAvailable) {
          setSourceNavigationError('Marketplaces are not available right now.');
          break;
        }
        applyBrowseDestination({ query: '', tab: 'sources' });
        setSourcePluginFilters(EMPTY_MARKETPLACE_SOURCE_PLUGIN_FILTERS);
        setSelectedSourceId(
          pendingPluginsNavigation.target === 'detail'
            ? pendingPluginsNavigation.sourceId
            : null,
        );
        if (
          pendingPluginsNavigation.target === 'detail' &&
          pendingPluginsNavigation.pluginKey
        ) {
          setPendingSourcePlugin({
            sourceId: pendingPluginsNavigation.sourceId,
            pluginKey: pendingPluginsNavigation.pluginKey,
            generation: sourceRequestGeneration.current,
          });
        }
        break;
      case 'entry-detail': {
        // A fresh visit, even to the agent already open: only a history
        // restore (Back) or the page's own back arrow keeps its saved tab.
        // The null-selection effect cannot see this, since React batches the
        // clear and the reselect into one update.
        clearAgentDetailTabRestore();
        setEntryDetailNonce((nonce) => nonce + 1);
        setMcpNavigation(
          pendingPluginsNavigation.mcpTarget
            ? {
                entryId: pendingPluginsNavigation.entryId,
                target: pendingPluginsNavigation.mcpTarget,
              }
            : null,
        );
        const agentId = localAgentIdFromEntryId(
          pendingPluginsNavigation.entryId,
        );
        if (
          agentId !== null ||
          pendingPluginsNavigation.entryId.startsWith('agent:shared:')
        ) {
          // A local agent (CAN-4266) opens on the Agents tab with no stale
          // search narrowing it.
          setQuery('');
          setCategory(null);
          setKindFilter('agent');
          setEntryDetailIntent('view');
          captureDetailReturnScrollTop();
          setSelectedEntryId(pendingPluginsNavigation.entryId);
          if (agentId !== null && pendingPluginsNavigation.intent === 'edit') {
            setPendingAgentEditId(agentId);
          }
          break;
        }
        setEntryDetailIntent(
          pendingPluginsNavigation.intent === 'connect' ? 'connect' : 'view',
        );
        // Related-item navigation from pipeline surfaces (CAN-2382). The
        // resolved entry decides whether management closes for an inline page
        // or remains behind a dialog-owned detail. The `from` context becomes
        // the detail's Back target: a source entry seeds the detail stack, a
        // source pipeline reopens its editor. The browse DOM is still mounted
        // when this intent is consumed, so the scroll capture is still valid.
        captureDetailReturnScrollTop();
        setSelectedEntryId(pendingPluginsNavigation.entryId);
        const from = pendingPluginsNavigation.from;
        if (
          from?.kind === 'entry' &&
          from.entryId !== pendingPluginsNavigation.entryId
        ) {
          setEntryDetailStack([from.entryId]);
        } else if (from?.kind === 'entry-context') {
          setEntryDetailStack(from.stack);
          setEntryDetailPipelineReturn(from.pipelineReturn ?? null);
          setEntryDetailFromInstalled(from.fromInstalled === true);
          const returnBrowse = from.managementReturn
            ? marketplaceManagementDestination(from.managementReturn)
            : (from.marketplace ?? null);
          setEntryDetailBrowseReturn(returnBrowse);
          // The page unmounted while the pipeline editor was open, so the
          // browse state behind the detail comes back through the intent.
          if (returnBrowse) {
            const normalized = normalizeMarketplaceNavigation(
              returnBrowse.tab,
              returnBrowse.focusSection ??
                Reflect.get(returnBrowse, 'ownership'),
            );
            applyBrowseDestination({ ...returnBrowse, ...normalized });
          }
        } else if (from?.kind === 'pipeline') {
          setEntryDetailPipelineReturn({
            pipelineId: from.pipelineId,
            cwd: from.cwd,
            filePath: from.filePath,
            source: from.source,
            sharedRemoteId: from.sharedRemoteId,
            returnToEntryId: from.returnToEntryId,
            returnToEntryContext: from.returnToEntryContext,
            returnToPipeline: from.returnToPipeline,
          });
        }
        break;
      }
      case 'browse-apps':
      case 'discovery':
        setPipelineFilterValues(DEFAULT_PIPELINE_FILTERS);
        setInstalledStatusFilter(null);
        setInstalledExpanded(false);
        setSelectedSourceId(null);
        // Both open discovery and differ only in the kind filter:
        // `browse-apps` narrows to MCP apps, while `discovery` is the
        // unfiltered browse surface and must not inherit an app-only filter
        // (that filter hides exactly the skills and plugins its callers want).
        setQuery(
          pendingPluginsNavigation.kind === 'discovery'
            ? (pendingPluginsNavigation.searchQuery ?? '')
            : '',
        );
        setCategory(null);
        setKindFilter(
          pendingPluginsNavigation.kind === 'browse-apps' ? 'app' : null,
        );
        searchInputRef.current?.focus();
        break;
      case 'marketplace-browse': {
        applyBrowseDestination(pendingPluginsNavigation);
        break;
      }
      default: {
        const exhaustive: never = pendingPluginsNavigation;
        void exhaustive;
        break;
      }
    }
    consumePluginsNavigation(pendingPluginsNavigation);
  }, [
    applyBrowseDestination,
    captureDetailReturnScrollTop,
    closePageOwnedDialogs,
    consumePluginsNavigation,
    pendingPluginsNavigation,
    marketplaceSourcesAvailable,
  ]);

  // Discovery's `useSkillList()` is its own hook instance with its own cache,
  // so a skill installed, created, imported or removed elsewhere (App Advisor,
  // an installed skill's detail page) only
  // reaches this projection by refreshing on the shared skills-changed event.
  // The refresh is tracked so a sender can wait for it.
  useSkillsChangedRefresh(refreshSkillsOrThrow);

  /**
   * Entry for an installed skill opened by identity (the Installed Skills list
   * or a deep link). That list and deep links can run ahead of this page's
   * inventory, and publisher installs are not listed as plain skill entries,
   * so the entry is built from the identity until the projection has it.
   */
  const installedSkillEntry = useCallback(
    (sourceId: string, name: string): UnifiedPluginEntry => {
      const record = skills.find(
        (skill) => skill.sourceId === sourceId && skill.name === name,
      );
      const built = buildInstalledSkillEntry({
        sourceId,
        name,
        description: record?.description ?? '',
        builtIn: record?.builtIn,
      });
      return entries.find((entry) => entry.id === built.id) ?? built;
    },
    [entries, skills],
  );

  /**
   * Open an installed skill's detail page as part of Your Installed Skills
   * (CAN-3483): `Customize > Installed > Skills > <name>`, with Back and the
   * Skills crumb returning to that list. `edit` opens a custom skill's edit
   * page over that detail (CAN-3485), so Cancel lands on the detail.
   */
  const openInstalledSkillDetail = useCallback(
    (skill: {
      sourceId: string;
      name: string;
      filePath?: string;
      edit?: true;
    }): void => {
      const entry = installedSkillEntry(skill.sourceId, skill.name);
      detailSelectionGeneration.current += 1;
      captureDetailReturnScrollTop();
      setEntryDetailIntent('view');
      setEntryDetailStack([]);
      setEntryDetailPipelineReturn(null);
      setEntryDetailFromInstalled(true);
      setEntryDetailBrowseReturn(marketplaceManagementDestination('skills'));
      setSkillDetailFilePath(
        skill.filePath ? { entryId: entry.id, filePath: skill.filePath } : null,
      );
      setInstalledSkillDetailEntry(entry);
      setSkillEditorEntryId(skill.edit ? entry.id : null);
      setSelectedEntryId(entry.id);
    },
    [captureDetailReturnScrollTop, installedSkillEntry],
  );

  // Store-backed skill deep link (Cmd+K palette, chat artifacts, App Advisor):
  // the pending payload survives this page's lazy mount. An installed skill
  // opens its detail page here; a shared skill opens its shared detail.
  const pendingSkillViewer = useNavigationStore((s) => s.pendingSkillViewer);
  // A shared skill is read by id, not from the search-filtered inventory. Its
  // own effect keeps inventory loads from cancelling and resending the read.
  // The link is consumed once its detail opens or its failure is shown, or
  // dropped when the page navigated, the context or Cloud account changed,
  // or the page closed during the read.
  const pendingSharedSkillId =
    pendingSkillViewer &&
    'kind' in pendingSkillViewer &&
    pendingSkillViewer.kind === 'shared'
      ? pendingSkillViewer.skillId
      : null;
  useEffect(() => {
    if (pendingSharedSkillId === null) return undefined;
    let cancelled = false;
    const generation = ++detailSelectionGeneration.current;
    sharedSkillLinkInFlight.current = pendingSharedSkillId;
    const settle = (open: () => void): void => {
      if (cancelled) return;
      sharedSkillLinkInFlight.current = null;
      if (generation === detailSelectionGeneration.current) {
        closePageOwnedDialogs();
        open();
      }
      useNavigationStore.getState().consumeSkillViewer();
    };
    void window.skills.getShared(pendingSharedSkillId).then(
      (detail) =>
        settle((): void => {
          setLinkedSharedSkill(detail);
          setSelectedEntryId(`skill:shared:${detail.id}`);
        }),
      (error: unknown) =>
        settle((): void =>
          setSourceNavigationError(resolveSharedResourceErrorMessage(error)),
        ),
    );
    return (): void => {
      cancelled = true;
    };
  }, [closePageOwnedDialogs, pendingSharedSkillId]);
  useEffect(
    () => (): void => {
      const inFlight = sharedSkillLinkInFlight.current;
      const pending = useNavigationStore.getState().pendingSkillViewer;
      if (
        inFlight !== null &&
        pending &&
        'kind' in pending &&
        pending.kind === 'shared' &&
        pending.skillId === inFlight
      )
        useNavigationStore.getState().consumeSkillViewer();
    },
    [],
  );
  useEffect(() => {
    if (
      !pendingSkillViewer ||
      ('kind' in pendingSkillViewer && pendingSkillViewer.kind === 'shared')
    )
      return;
    closePageOwnedDialogs();
    openInstalledSkillDetail({
      sourceId: pendingSkillViewer.sourceId,
      name: pendingSkillViewer.skillName,
      ...(pendingSkillViewer.filePath
        ? { filePath: pendingSkillViewer.filePath }
        : {}),
    });
    useNavigationStore.getState().consumeSkillViewer();
  }, [closePageOwnedDialogs, openInstalledSkillDetail, pendingSkillViewer]);
  const selectEntry = useCallback(
    (selected: UnifiedPluginEntry, fromInstalled: boolean): void => {
      // A bundled skill has no detail of its own; it opens its plugin, and
      // does nothing once that plugin is gone from the list (CAN-4844).
      const entry =
        selected.ref.type === 'plugin-skill'
          ? entries.find(
              (candidate) => candidate.id === selected.bundledBy?.entryId,
            )
          : selected;
      if (entry === undefined) return;
      // The user's own choice outranks a shared-skill link still being read.
      detailSelectionGeneration.current += 1;
      if (entry.ref.type === 'curated-pipeline') {
        const key = entry.ref.key;
        const row = capabilityInventory.curated?.rows.find(
          (row) => row.key === key,
        );
        if (row) capabilityInventory.curated?.onSelect(row);
        return;
      }
      setEntryDetailIntent('view');
      if (entryUsesDetailPage(entry, servers)) {
        captureDetailReturnScrollTop();
        // The Installed section lists only installed content, so a detail it
        // opens keeps the Installed breadcrumb level just like the strip.
        setEntryDetailFromInstalled(fromInstalled || installedExpanded);
        setEntryDetailBrowseReturn(currentDetailReturnRef.current);
      }
      setSelectedEntryId(entry.id);
    },
    [
      captureDetailReturnScrollTop,
      capabilityInventory.curated,
      entries,
      installedExpanded,
      servers,
    ],
  );
  const handleSelectEntry = useCallback(
    (entry: UnifiedPluginEntry): void => selectEntry(entry, false),
    [selectEntry],
  );
  const refreshCollectionResources = useCallback(async (): Promise<void> => {
    await Promise.all([
      refreshCollectionList(),
      refreshCollectionShares(),
      refreshSkills(),
      reloadMarketplaces(),
      refreshServers(),
    ]);
  }, [
    refreshCollectionList,
    refreshCollectionShares,
    refreshSkills,
    reloadMarketplaces,
    refreshServers,
  ]);
  const handleDuplicateCollection = useCallback(
    async (entry: UnifiedPluginEntry): Promise<void> => {
      if (entry.ref.type !== 'local-collection') return;
      const context = collectionScope;
      const key = `${context.key}/${entry.id}/duplicate`;
      if (
        collectionMutations.current.has(key) ||
        collectionPending.current === context
      )
        return;
      if (collectionCopyReconciliation.current.has(key)) {
        setCollectionActionError(
          'The copy outcome is still unknown. Check the collection list on your desktop before creating another copy.',
        );
        return;
      }
      collectionMutations.current.add(key);
      collectionPending.current = context;
      setPendingCollectionScope(context);
      setCollectionActionError('');
      try {
        const copy = await window.collections.duplicateCollection({
          collectionId: entry.ref.collectionId,
        });
        if (!isLocalCollectionConfig(copy) || !copy.revision)
          throw new Error('The desktop returned an incomplete copy response.');
        if (currentCollectionContext.current !== context) return;
        // Creation is already committed. A failed refresh must never create again.
        try {
          await refreshCollectionList();
        } catch {
          if (currentCollectionContext.current === context)
            setCollectionActionError(
              'Collection copied, but the list could not refresh.',
            );
        }
        if (currentCollectionContext.current === context)
          setCollectionEditor({ id: copy.id, context: collectionContextKey });
      } catch (error) {
        // An IPC rejection cannot establish whether the non-idempotent create
        // committed. Inventory reads alone cannot identify that outcome.
        collectionCopyReconciliation.current.add(key);
        if (currentCollectionContext.current !== context) return;
        const message =
          error instanceof Error
            ? error.message
            : 'Could not copy the collection.';
        try {
          await refreshCollectionList();
          if (currentCollectionContext.current === context)
            setCollectionActionError(
              `${message} The copy outcome is still unknown. Check the refreshed list on your desktop before creating another copy.`,
            );
        } catch {
          collectionCopyReconciliation.current.add(key);
          if (currentCollectionContext.current === context)
            setCollectionActionError(
              `${message} Could not reconcile the collection list. Refresh before copying again.`,
            );
        }
      } finally {
        collectionMutations.current.delete(key);
        if (collectionPending.current === context)
          collectionPending.current = null;
        setPendingCollectionScope((pending) =>
          pending === context ? null : pending,
        );
      }
    },
    [collectionContextKey, collectionScope, refreshCollectionList],
  );
  const editCollection = useCallback(
    (entry: UnifiedPluginEntry): void => {
      if (entry.ref.type === 'local-collection')
        setCollectionEditor({
          id: entry.ref.collectionId,
          context: collectionContextKey,
        });
    },
    [collectionContextKey],
  );
  const duplicateCollection = useCallback(
    (entry: UnifiedPluginEntry): void => {
      void handleDuplicateCollection(entry);
    },
    [handleDuplicateCollection],
  );
  // A custom skill's row menu Edit opens its edit page (CAN-3485, CAN-4844).
  const handleEditEntry = useCallback(
    (entry: UnifiedPluginEntry): void => {
      if (entry.ref.type === 'skill')
        openInstalledSkillDetail({
          sourceId: entry.ref.sourceId,
          name: entry.ref.skillName,
          edit: true,
        });
    },
    [openInstalledSkillDetail],
  );
  const automationActivities = capabilityInventory.automationActivities;
  const openAutomationUpdate = automationUpdate.openUpdate;
  const handleUpdateEntry = useCallback(
    async (entry: UnifiedPluginEntry): Promise<void> => {
      if (entry.ref.type === 'skill') {
        await updateSkillEntry(entry);
        return;
      }
      if (entry.ref.type === 'local-collection') {
        const context = collectionScope;
        setCollectionActionError('');
        try {
          const local = await window.collections.loadCollection(
            entry.ref.collectionId,
          );
          if (currentCollectionContext.current !== context) return;
          if (!local?.revision)
            throw new Error(
              'Could not read the current collection. Refresh and try again.',
            );
          const result = await window.collections.applySharedUpdate({
            collectionId: local.id,
            expectedRevision: local.revision,
          });
          if (currentCollectionContext.current !== context) return;
          const limits = [
            result.preservedLegacyMcpRefs
              ? 'Existing MCP server references were kept because this share does not describe them.'
              : '',
            result.uninstalledResourceLabels?.length
              ? `These package resources were not installed: ${result.uninstalledResourceLabels.join(', ')}.`
              : '',
            result.keptLocalFiles?.length
              ? `Existing local files were kept: ${result.keptLocalFiles.join(', ')}.`
              : '',
          ]
            .filter(Boolean)
            .join(' ');
          setCollectionActionError(limits);
        } catch (error) {
          if (currentCollectionContext.current === context) {
            // CAN-10146 R3: without the IPC wrapper, and with one piece of
            // refresh advice: a message that already gives one (main adds
            // its own when it made changes) gets no second.
            const message = extractIpcErrorMessage(error);
            setCollectionActionError(
              /\brefresh\b/i.test(message)
                ? message
                : `${message} Some resource imports may have completed. Refresh before retrying.`,
            );
          }
        } finally {
          if (currentCollectionContext.current === context) {
            try {
              await refreshCollectionResources();
            } catch {
              if (currentCollectionContext.current === context)
                setCollectionActionError((message) =>
                  `${message} Could not refresh the collection inventory.`.trim(),
                );
            }
          }
        }
        return;
      }
      if (entry.ref.type === 'pipeline') {
        // TODO(follow-up under CAN-4837, "Apply team-shared pipeline updates
        // from Customize Workflows"): the existing pipeline APIs can read install
        // provenance and the current team share, but none can re-import that
        // share over its installed local copy. Keep this branch explicit so a
        // pipeline update never degrades into opening details and pretending
        // the update was applied.
        throw new Error('Pipeline updates are not available yet.');
      }
      if (entry.ref.type !== 'automation') return;
      // The install wizard applies the update in place; a load failure
      // rejects into the Updates failure report.
      const activityId = entry.ref.activityId;
      const activity = automationActivities.find(
        (candidate) => candidate.id === activityId,
      );
      if (activity) await openAutomationUpdate(activity);
      else handleSelectEntry(entry);
    },
    [
      automationActivities,
      handleSelectEntry,
      openAutomationUpdate,
      updateSkillEntry,
      collectionScope,
      refreshCollectionResources,
    ],
  );
  // A requirement chip on a multi-connection plugin card opens that
  // integration's card (REG-3033).
  const handleOpenEntryId = useCallback(
    (entryId: string): void => {
      const target = entries.find((entry) => entry.id === entryId);
      if (target) selectEntry(target, false);
    },
    [entries, selectEntry],
  );
  // An item created from the Add menu opens its detail, as its row would.
  const openCreatedCustomItem = useOpenCreatedCustomItem(
    entries,
    handleSelectEntry,
  );
  // A source plugin opens the catalog entry the inventory built for it; a
  // plugin the catalog does not list stays non-interactive.
  const sourcePluginEntry = useCallback(
    (sourceId: string, pluginKey: string): UnifiedPluginEntry | undefined => {
      const source = marketplaceSources.sources?.find(
        (entry) => entry.id === sourceId,
      );
      const entryId =
        source?.kind === 'curated'
          ? `curated:${pluginKey}`
          : `mkt:${sourceId}/${pluginKey}`;
      return followOpenEntry(entries, listingIds, entryId)?.row;
    },
    [entries, listingIds, marketplaceSources.sources],
  );

  useEffect(() => {
    if (
      !pendingSourcePlugin ||
      pendingSourcePlugin.generation !== sourceRequestGeneration.current ||
      !showingSources ||
      marketplaceSources.loading ||
      marketplaceSources.sources === null ||
      loading ||
      capabilityInventory.loading
    )
      return;
    const source = marketplaceSources.sources.find(
      (entry) => entry.id === pendingSourcePlugin.sourceId,
    );
    if (!source) {
      setPendingSourcePlugin(null);
      return;
    }
    const plugin = source.plugins.find(
      (entry) =>
        entry.key.toLowerCase() === pendingSourcePlugin.pluginKey.toLowerCase(),
    );
    // A link can name a plugin by its listing, which its installed row does not.
    const entry = sourcePluginEntry(
      source.id,
      plugin?.key ?? pendingSourcePlugin.pluginKey,
    );
    if (entry) handleSelectEntry(entry);
    else
      setSourceNavigationError(
        'This plugin is no longer available. Choose another plugin or return to Marketplaces.',
      );
    setPendingSourcePlugin(null);
  }, [
    pendingSourcePlugin,
    showingSources,
    marketplaceSources.loading,
    marketplaceSources.sources,
    loading,
    capabilityInventory.loading,
    sourcePluginEntry,
    handleSelectEntry,
  ]);

  // Only the shared lists, so the card handler is not rebuilt on every
  // unrelated inventory change.
  const {
    sharedSkills,
    sharedCollections,
    sharedAgents,
    sharedPlugins,
    sharedBlueprints,
  } = capabilityInventory;
  const sharedInstallInventory = useMemo(
    () => ({
      sharedSkills,
      sharedCollections,
      sharedAgents,
      sharedPlugins,
      sharedBlueprints,
      sharedAutomations: capabilityInventory.sharedAutomations,
    }),
    [
      sharedSkills,
      sharedCollections,
      sharedAgents,
      sharedPlugins,
      sharedBlueprints,
      capabilityInventory.sharedAutomations,
    ],
  );
  const handleAddEntry = useCallback(
    (entry: UnifiedPluginEntry): void => {
      // A shared resource's Add opens the install review straight from the
      // card (CAN-3710); the detail page is not visited first. A private
      // share has nothing to install from here, so it opens its detail.
      const installLink = marketplaceEntryInstallLink(
        entry.ref,
        sharedInstallInventory,
      );
      if (installLink !== undefined) {
        if (installLink === null) {
          handleSelectEntry(entry);
          return;
        }
        if (installLink.entity === 'agent') {
          // The card's Add confirms the revision the list read.
          const shown = sharedInstallInventory.sharedAgents.find(
            (agent) => agent.id === installLink.externalId,
          );
          openInAppAgentInstall(
            installLink,
            shown ? { contentHash: shown.contentHash } : null,
          );
          return;
        }
        useNavigationStore.getState().openShareInstall(installLink, 'in-app');
        return;
      }
      const opensAddSurface =
        entry.ref.type === 'curated-mcp' ||
        entry.ref.type === 'curated-plugin' ||
        entry.ref.type === 'marketplace-plugin';
      if (!opensAddSurface) {
        handleSelectEntry(entry);
        return;
      }
      detailSelectionGeneration.current += 1;
      setEntryDetailIntent('add');
      if (entryUsesDetailPage(entry, servers)) {
        captureDetailReturnScrollTop();
        setEntryDetailFromInstalled(installedExpanded);
        setEntryDetailBrowseReturn(currentDetailReturnRef.current);
      }
      setSelectedEntryId(entry.id);
    },
    [
      captureDetailReturnScrollTop,
      handleSelectEntry,
      sharedInstallInventory,
      installedExpanded,
      servers,
    ],
  );

  const openDetail =
    retainedDetail?.openedId === selectedEntryId ? retainedDetail : null;
  const openRowId = openDetail?.entry.id;
  const openListingId = openDetail?.listingId;
  // Resolved against the full projection, not `visibleEntries`: a detail
  // surface must survive the user switching away from the MCP servers tab.
  const followedEntry = useMemo(
    () =>
      selectedEntryId === null
        ? null
        : followOpenEntry(
            entries,
            listingIds,
            selectedEntryId,
            openRowId !== undefined && openListingId !== undefined
              ? { rowId: openRowId, listingId: openListingId }
              : null,
          ),
    [entries, listingIds, openListingId, openRowId, selectedEntryId],
  );
  const foundSelectedEntry = useMemo(() => {
    if (followedEntry) return followedEntry.row;
    // Dedupe affects browsing only. Direct shared-agent links still resolve
    // from the unfiltered shared inventory and retain their install review.
    if (!selectedEntryId?.startsWith('agent:shared:')) return null;
    return (
      buildUnifiedPluginEntries({
        curatedPlugins: [],
        marketplaces: [],
        installedSkills: [],
        mcpServers: [],
        mcpStatuses: [],
        curatedMcpServers: [],
        providerConnectors: [],
        sharedAgents: capabilityInventory.sharedAgents,
      }).find((item) => item.id === selectedEntryId) ?? null
    );
  }, [followedEntry, selectedEntryId, capabilityInventory.sharedAgents]);
  // Shared skills and collections are filtered server-side. Retain the last
  // resolved entry so a rename that stops matching the query does not close
  // its open detail page when the refreshed inventory omits that row.
  useEffect(() => {
    if (selectedEntryId === null) {
      setRetainedDetail(null);
    } else if (foundSelectedEntry) {
      setRetainedDetail({
        openedId: selectedEntryId,
        entry: foundSelectedEntry,
        listingId: followedEntry?.listingId ?? foundSelectedEntry.id,
      });
    }
  }, [followedEntry?.listingId, foundSelectedEntry, selectedEntryId]);
  useEffect(() => {
    if (
      showingSources &&
      selectedSourceId &&
      marketplaceSources.sources !== null &&
      !selectedSource
    ) {
      setSelectedEntryId(null);
      setRetainedDetail(null);
    }
  }, [
    marketplaceSources.sources,
    selectedSource,
    selectedSourceId,
    showingSources,
  ]);
  const selectedEntry = useMemo(() => {
    const base =
      foundSelectedEntry ??
      openDetail?.entry ??
      (installedSkillDetailEntry?.id === selectedEntryId
        ? installedSkillDetailEntry
        : null) ??
      (linkedSharedSkillEntry?.id === selectedEntryId
        ? linkedSharedSkillEntry
        : null) ??
      // A shared automation the browse inventory does not list, such as the
      // user's own public-link-only share outside "Shared by me", still opens
      // by id: its detail loads the share and reports the real name.
      (selectedEntryId === null
        ? null
        : (pendingSharedAutomationEntry(selectedEntryId) ??
          pendingLocalAgentEntry(selectedEntryId)));
    if (!base) return null;
    return detailNameOverride &&
      detailNameOverride.id === base.id &&
      detailNameOverride.name !== base.name
      ? { ...base, name: detailNameOverride.name }
      : base;
  }, [
    detailNameOverride,
    foundSelectedEntry,
    openDetail,
    installedSkillDetailEntry,
    linkedSharedSkillEntry,
    selectedEntryId,
  ]);
  const selectedAccountRow = useMemo(
    () => (selectedEntry ? accountRowOf(selectedEntry, servers) : undefined),
    [selectedEntry, servers],
  );
  const accountRequests = useAccountMcpActionRequests({
    clearSurfaceError: (): void => setMcpRowError(''),
    servers,
    curatedEntries: curatedMcpServers,
    statuses: mcpStatuses,
    loading: mcpLoading,
    accountConnectionsAvailable,
    accountConnectionsUnavailableReason,
    refresh: refreshServers,
    mcpSurfaceInForeground: customizeMcpSurfaceInForeground({
      activeTab: kindFilter,
      selectedEntryId,
      selectedEntryType: selectedEntry?.ref.type,
    }),
    detailRowId: selectedAccountRow
      ? (selectedAccountRow.accountConnectionId ?? selectedAccountRow.id)
      : null,
    openDeviceEditor: (serverId): void => {
      setMcpEditAccount(null);
      setMcpEditServerId(serverId);
    },
    openCloudEditor: (connection): void => {
      setMcpEditServerId(null);
      setMcpEditAccount(connection);
    },
  });

  const { connectRow: connectAccountRow, pendingOf: accountPendingOf } =
    accountRequests;
  const openNeedsYouConnect = useCallback<McpNeedsYouHost['openConnect']>(
    async (serverKey, desktopOnly): Promise<boolean | undefined> => {
      if (curatedMcpLoading) return false;
      const matchesKey = (candidate: UnifiedPluginEntry): boolean =>
        candidate.ref.type === 'curated-mcp' && candidate.ref.key === serverKey;
      let entry = entries.find(matchesKey);
      if (!desktopOnly) {
        if (!entry || curatedMcpError !== null) return false;
        handleSelectEntry(entry);
        return true;
      }
      const matchesAvailability = (
        candidate: (typeof curatedMcpServers)[number],
      ): boolean =>
        candidate.key === serverKey && curatedMcpDesktopOnly(candidate);
      if (!curatedMcpServers.some(matchesAvailability)) {
        const generation = ++detailSelectionGeneration.current;
        const refreshed = await refreshCuratedMcp();
        if (
          !desktopOnly.isCurrent() ||
          detailSelectionGeneration.current !== generation
        )
          return;
        const curated = refreshed.find(matchesAvailability);
        if (!curated) return false;
        entry ??= buildUnifiedPluginEntries({
          curatedPlugins: [],
          marketplaces: [],
          installedSkills: [],
          mcpServers: pickerServers,
          mcpStatuses,
          curatedMcpServers: [curated],
          providerConnectors: providerConnectors ?? [],
        }).find(matchesKey);
      }
      if (!entry) return false;
      handleSelectEntry(entry);
      return true;
    },
    [
      entries,
      handleSelectEntry,
      curatedMcpLoading,
      curatedMcpError,
      curatedMcpServers,
      refreshCuratedMcp,
      pickerServers,
      mcpStatuses,
      providerConnectors,
    ],
  );
  const openNeedsYouAccount = useCallback(
    (serverKey: string, connectionId: string): void => {
      const row = servers.find(
        (candidate): boolean =>
          candidate.scope === 'account' &&
          candidate.accountConnection?.id === connectionId &&
          candidate.accountConnection.serverKey === serverKey,
      );
      if (!row) return;
      const entry = buildUnifiedPluginEntries({
        curatedPlugins: [],
        marketplaces: [],
        installedSkills: [],
        mcpServers: [row],
        mcpStatuses: [],
        curatedMcpServers: [],
        providerConnectors: [],
      }).find((candidate): boolean => candidate.ref.type === 'local-mcp');
      if (!entry) return;
      setRetainedDetail({
        openedId: entry.id,
        entry,
        listingId: entry.id,
      });
      handleSelectEntry(entry);
      setEntryDetailNonce((nonce): number => nonce + 1);
    },
    [servers, handleSelectEntry],
  );
  const mcpNeedsYou = useMcpNeedsYouHost({
    servers,
    curatedServers: curatedMcpServers,
    curatedLoading: curatedMcpLoading,
    curatedError: curatedMcpError,
    loading: mcpLoading,
    error: mcpError,
    accountConnectionsAvailable,
    accountConnectionsUnavailableReason,
    active: activeCatalogTab === 'app',
    hasConnectTarget: (serverKey): boolean =>
      entries.some(
        (entry): boolean =>
          entry.ref.type === 'curated-mcp' && entry.ref.key === serverKey,
      ),
    openConnect: openNeedsYouConnect,
    openAccount: openNeedsYouAccount,
    signIn: (connectionId): void => {
      const row = servers.find(
        (candidate): boolean =>
          candidate.scope === 'account' &&
          candidate.accountConnection?.id === connectionId,
      );
      if (!row?.accountConnection) return;
      const result = connectAccountRow(row);
      if (result.kind !== 'accepted')
        openNeedsYouAccount(row.accountConnection.serverKey, connectionId);
    },
    addAnotherAccount: (serverKey): void => {
      const entry = entries.find(
        (candidate): boolean =>
          candidate.ref.type === 'curated-mcp' &&
          candidate.ref.key === serverKey,
      );
      if (entry) handleSelectEntry(entry);
    },
  });
  const mcpBannerError =
    mcpRowError || mcpRowReadError || accountRequests.error;
  // A cloud refusal's code stays out of the sentence but at hand.
  const mcpBannerErrorCode =
    mcpRowError === '' && mcpRowReadError === null && mcpBannerError !== ''
      ? accountRequests.errorCode
      : null;

  const mcpRowActions = useMemo((): CustomizeMcpRowActions => {
    // Connect and Edit do not key a kept result, so the fallback is harmless.
    const authDefault = mcpAuthDefault ?? DEFAULT_MCP_HTTP_AUTH_HANDLER;
    // The probe alone: the row keeps its outcome, and the caller refreshes the
    // status cache separately so a failed read cannot read as a failed probe.
    const runTest = async (target: McpTestTarget): Promise<void> => {
      setMcpRowError('');
      const result = await window.mcpServers.testConnection(
        target.serverId,
        target.configId,
      );
      if (!result.success) throw new Error(result.error ?? result.message);
    };
    return {
      formatTimestamp: formatRelativeTime,
      // The shared row shows a thrown message verbatim.
      onError: (message) => setMcpRowError(extractIpcErrorMessage(message)),
      test: (entry) => {
        // One decision for every reason Test is held back or offered.
        const gate = mcpRowTestEligibility(entry, mcpRowReadiness);
        if (!gate.available) return gate;
        const { target } = gate;
        if (target === undefined)
          return {
            available: true,
            target: undefined,
            run: () => {
              handleSelectEntry(entry);
              return Promise.resolve('opened' as const);
            },
          };
        const { run, refresh } = mcpRowTestRun(
          () => runTest(target),
          refreshMcpStatuses,
        );
        return { available: true, target, run, refresh };
      },
      pending: (entry) => {
        const target = mcpDeviceConnectTarget(entry, servers, authDefault);
        if (!target) {
          const accountRow = accountRowOf(entry, servers);
          const pending = accountRow && accountPendingOf(accountRow);
          return pending ? { onCancel: pending.cancel } : undefined;
        }
        const curated =
          target.configId === undefined
            ? undefined
            : curatedRowSignIn.get(
                mcpSignInTargetKey({
                  serverId: target.serverId,
                  configId: target.configId,
                }),
              );
        if (curated && curated.store.getState().phase !== 'idle') {
          return { onCancel: () => curated.cancel() };
        }
        if (rowMcp.connectingKey === null) return undefined;
        const active = rowMcp.servers.find(
          (server) =>
            server.key === rowMcp.connectingKey &&
            server.serverId === target.serverId &&
            server.configId === target.configId,
        );
        return active
          ? {
              authorizationUrl: rowMcp.signInUrl,
              onCancel: () => rowMcp.cancelConnect(),
            }
          : undefined;
      },
      connect: (entry) => {
        if (rowMcp.connectingKey !== null)
          return {
            available: false,
            reason: 'Finish the current login first.',
          };
        if (!mcpDeviceConnectTarget(entry, servers, authDefault)) {
          const accountRow = accountRowOf(entry, servers);
          const connection = accountRow?.accountConnection;
          // A custom connection has no catalog entry for Add to open, so its
          // Connect and Reconnect start here. Curated rows keep their detail.
          if (accountRow && connection?.kind === 'CUSTOM') {
            if (accountPendingOf(accountRow))
              return {
                available: false,
                reason: 'Finish the current login first.',
              };
            return {
              available: true,
              run: () => {
                setMcpRowError('');
                const started = connectAccountRow(accountRow);
                if (started.kind === 'unsupported')
                  throw new Error(started.message);
                // Blocked starts nothing: the detail says what it waits for.
                if (started.kind === 'blocked') handleSelectEntry(entry);
              },
            };
          }
        }
        // A device server's sign-in decision reads the status and the sign-in
        // state, both resolved under the current default.
        const gate = mcpRowConnectEligibility(
          entry,
          mcpRowConnectReadiness,
          readRemoteControlContext().mode === 'remote',
        );
        if (!gate.available) return gate;
        if (gate.target === null)
          return { available: true, run: () => handleAddEntry(entry) };
        // The sign-in read's entry for this very target, as the gate found it.
        const { target, detected: server } = gate;
        // The scope and the saved revision this click was made under.
        const isCurrent = mcpRowConnectIsCurrent(
          mcpRowReadiness,
          latestMcpRowReadiness,
          target,
        );
        const keyedConfigId = mcpKeyedRowConfigId(server, target);
        if (keyedConfigId !== undefined) {
          const selected = {
            serverId: target.serverId,
            configId: keyedConfigId,
          };
          const session = curatedRowSignIn.get(mcpSignInTargetKey(selected));
          if (!session)
            return { available: false, reason: 'Loading connection settings.' };
          return {
            available: true,
            run: async (onProbeStarted) => {
              setMcpRowError('');
              if (!isCurrent()) return 'cancelled';
              const outcome = await session.run(
                { kind: 'connect', target: selected },
                () => {
                  if (isCurrent()) onProbeStarted();
                },
              );
              if (!isCurrent() || outcome.kind === 'cancelled')
                return 'cancelled';
              if (outcome.kind === 'usable') {
                void refreshMcpStatuses().catch(reportClientAppError);
                return;
              }
              if (outcome.kind === 'uncertain')
                throw new Error(
                  'Couldn’t confirm that sign-in started. Connect again to check.',
                );
              throw new Error(
                'Couldn’t connect to this server. Connect again to retry.',
              );
            },
          };
        }
        return {
          available: true,
          run: (onProbeStarted) =>
            runMcpRowConnect({
              entry,
              target,
              detected: server,
              connect: (signIn, options) => rowMcp.connect(signIn, options),
              runTest,
              refreshStatuses: refreshMcpStatuses,
              clearError: () => setMcpRowError(''),
              onProbeStarted,
              isCurrent,
            }),
        };
      },
      edit: (entry) => {
        if (!mcpHasMultipleTargets(entry)) {
          const connectionId =
            entry.integration?.connections[0]?.accountConnectionId;
          const connection = servers.find((server) =>
            connectionId !== undefined
              ? server.accountConnection?.id === connectionId
              : entry.ref.type === 'local-mcp' &&
                server.id === entry.ref.serverId &&
                server.accountConnection?.configId === entry.ref.configId,
          )?.accountConnection;
          if (connection)
            return {
              available: true,
              run: (): void => {
                accountRequests.detailSignIn.clearError(
                  accountMcpConnectionKey(connection),
                );
                setMcpEditAccount(connection);
              },
            };
        }
        const target = mcpDeviceEditTarget(entry, servers, authDefault);
        return target
          ? {
              available: true,
              run: (): void => {
                accountRequests.detailSignIn.clearError(target.serverId);
                setMcpEditServerId(target.serverId);
              },
            }
          : {
              available: true,
              run: () => handleSelectEntry(entry),
            };
      },
    };
  }, [
    accountPendingOf,
    accountRequests.detailSignIn,
    connectAccountRow,
    curatedRowSignIn,
    handleAddEntry,
    handleSelectEntry,
    latestMcpRowReadiness,
    mcpAuthDefault,
    mcpRowConnectReadiness,
    mcpRowReadiness,
    refreshMcpStatuses,
    rowMcp,
    servers,
  ]);

  useEffect(() => {
    setDetailNameOverride(null);
  }, [selectedEntryId]);
  const selectedEntryUsesDetailPage = useMemo(() => {
    if (!selectedEntry) return false;
    return entryUsesDetailPage(selectedEntry, servers);
  }, [selectedEntry, servers]);
  const selectedDetailPageEntryId =
    selectedEntryUsesDetailPage && selectedEntry ? selectedEntryId : null;
  const skillEditorOpen =
    selectedDetailPageEntryId !== null &&
    skillEditorEntryId === selectedDetailPageEntryId;

  useEffect(() => {
    const previousId = detailPageEntryIdRef.current;
    detailPageEntryIdRef.current = selectedDetailPageEntryId;
    if (
      selectedDetailPageEntryId !== null &&
      previousId !== selectedDetailPageEntryId
    ) {
      // Entering a detail page or hopping between related details: both start
      // reading from the top.
      if (pageScrollRef.current) pageScrollRef.current.scrollTop = 0;
    } else if (previousId !== null && selectedDetailPageEntryId === null) {
      if (pageScrollRef.current) {
        pageScrollRef.current.scrollTop = detailReturnScrollTopRef.current;
      }
    }
  }, [selectedDetailPageEntryId]);

  useEffect(() => {
    if (
      pendingScrollTop.current === null ||
      loading ||
      skillsLoading ||
      capabilityInventory.loading ||
      marketplaceSources.loading
    )
      return;
    if (pageScrollRef.current)
      pageScrollRef.current.scrollTop = pendingScrollTop.current;
    pendingScrollTop.current = null;
  }, [
    selectedDetailPageEntryId,
    selectedSourceId,
    loading,
    skillsLoading,
    capabilityInventory.loading,
    marketplaceSources.loading,
  ]);
  // After the scroll restores above, so the notice wins (CAN-7362).
  const mcpCleanupNoticeRef = useRevealReportedMcpCleanupNotice(
    selectedDetailPageEntryId,
  );

  const closeEntryDetail = useCallback((): void => {
    detailSelectionGeneration.current += 1;
    setPendingAgentEditId(null);
    setSelectedEntryId(null);
    setEntryDetailIntent('view');
    setEntryDetailStack([]);
    setEntryDetailPipelineReturn(null);
    setEntryDetailFromInstalled(false);
    setEntryDetailBrowseReturn(null);
    setSkillDetailFilePath(null);
    setInstalledSkillDetailEntry(null);
    setLinkedSharedSkill(null);
    setSkillEditorEntryId(null);
  }, []);
  useEffect(() => {
    if (!selectedSource || !selectedEntry) return;
    const ref = selectedEntry.ref;
    const key =
      ref.type === 'marketplace-plugin' &&
      ref.marketplaceId === selectedSource.id
        ? ref.pluginName
        : ref.type === 'curated-plugin' && selectedSource.kind === 'curated'
          ? ref.key
          : null;
    if (
      key !== null &&
      !selectedSource.plugins.some(
        (plugin) => plugin.key.toLowerCase() === key.toLowerCase(),
      )
    ) {
      closeEntryDetail();
      setSourceNavigationError(
        'This plugin is no longer available. Choose another plugin or return to Marketplaces.',
      );
    }
  }, [selectedSource, selectedEntry, closeEntryDetail]);

  const navigateBackFromEntryDetail = useCallback((): void => {
    const managementReturn = entryDetailBrowseReturn;
    closeEntryDetail();
    if (managementReturn !== null) applyBrowseDestination(managementReturn);
  }, [applyBrowseDestination, closeEntryDetail, entryDetailBrowseReturn]);

  // --- Local agents (CAN-4266) ---
  const {
    localAgentDefinitions,
    localAgentsLoaded,
    localAgentsLoading,
    localAgentsError,
    refreshLocalAgents,
  } = capabilityInventory;
  const saveAgent = useAgentsStore((state) => state.save);
  const removeAgent = useAgentsStore((state) => state.remove);
  const agentDialogTarget =
    agentDialog && agentDialog.mode !== 'create'
      ? (localAgentDefinitions.find(
          (agent) => agent.id === agentDialog.agentId,
        ) ?? null)
      : null;
  // A pending editor asks for a fresh agent list: the cached one may predate
  // an agent created elsewhere while this page held no subscription.
  const [pendingAgentEditRefreshed, setPendingAgentEditRefreshed] =
    useState(false);
  useEffect(() => {
    setPendingAgentEditRefreshed(false);
    if (pendingAgentEditId === null) return undefined;
    let current = true;
    void refreshLocalAgents().finally(() => {
      if (current) setPendingAgentEditRefreshed(true);
    });
    return (): void => {
      current = false;
    };
  }, [pendingAgentEditId, refreshLocalAgents]);
  // A pending editor opens once that fresh load settled without an error and
  // the inventory resolves it, exactly once: the editor seeds its fields when it opens, so
  // a cached definition could save stale values over a newer one. A later
  // refresh never reopens a dismissed editor, and only an inventory that
  // settled after the fresh load leaves its detail to report it missing.
  useEffect(() => {
    if (pendingAgentEditId === null || !pendingAgentEditRefreshed) return;
    // A failed read keeps the cached list, which may predate the agent; the
    // request waits for a successful one (the detail offers Try again).
    if (localAgentsLoading || localAgentsError) return;
    if (
      localAgentDefinitions.some((agent) => agent.id === pendingAgentEditId)
    ) {
      setAgentDialog({ mode: 'edit', agentId: pendingAgentEditId });
      setPendingAgentEditId(null);
    } else if (localAgentsLoaded) {
      setPendingAgentEditId(null);
    }
  }, [
    localAgentDefinitions,
    localAgentsLoaded,
    localAgentsLoading,
    localAgentsError,
    pendingAgentEditId,
    pendingAgentEditRefreshed,
  ]);
  // An agent deleted elsewhere takes its editor or confirmation with it.
  useEffect(() => {
    if (
      agentDialog &&
      agentDialog.mode !== 'create' &&
      localAgentsLoaded &&
      !localAgentsLoading &&
      !localAgentsError &&
      agentDialogTarget === null
    ) {
      setAgentDialog(null);
    }
  }, [
    agentDialog,
    agentDialogTarget,
    localAgentsLoaded,
    localAgentsLoading,
    localAgentsError,
  ]);
  const [agentDeletePending, setAgentDeletePending] = useState(false);
  const [agentDeleteError, setAgentDeleteError] = useState<string | null>(null);
  // Electron main already recorded the rejection: show it, never record it
  // a second time from the dialog.
  const [agentDeleteRecorded, setAgentDeleteRecorded] = useState(false);
  const agentDeleteInFlightRef = useRef(false);
  const selectedEntryForAgentDeleteRef = useRef<string | null>(null);
  useEffect(() => {
    selectedEntryForAgentDeleteRef.current = selectedLocalAgentId;
  }, [selectedLocalAgentId]);
  const openAgentDialog = useCallback((dialog: AgentDialog): void => {
    setAgentDeleteError(null);
    setAgentDeleteRecorded(false);
    setAgentDialog(dialog);
  }, []);
  const handleSaveAgent = useCallback(
    async (request: SaveAgentModelRequest): Promise<void> => {
      const saved = await saveAgent(request);
      if (request.id === undefined)
        openCreatedCustomItem({ kind: 'agent', agentId: saved.id });
    },
    [openCreatedCustomItem, saveAgent],
  );
  const handleConfirmDeleteAgent = useCallback(
    (agentId: string): void => {
      if (agentDeleteInFlightRef.current) return;
      agentDeleteInFlightRef.current = true;
      setAgentDeletePending(true);
      setAgentDeleteError(null);
      setAgentDeleteRecorded(false);
      void (async (): Promise<void> => {
        try {
          await removeAgent(agentId);
          setAgentDialog(null);
          // The detail closes only once the agent is really gone.
          if (selectedEntryForAgentDeleteRef.current === agentId) {
            navigateBackFromEntryDetail();
          }
        } catch (error: unknown) {
          const appError = toAppError(resolveClientAppError(error));
          setAgentDeleteError(
            modelPresetErrorMessage(extractIpcErrorMessage(error)),
          );
          setAgentDeleteRecorded(appError?.recordedBy !== undefined);
        } finally {
          agentDeleteInFlightRef.current = false;
          setAgentDeletePending(false);
        }
      })();
    },
    [navigateBackFromEntryDetail, removeAgent],
  );
  // A Personal/organization switch takes the previous context's dialogs,
  // including any open Share dialog, pending editor and open agent detail
  // with it.
  useWorkspaceContextReset((): void => {
    closePageOwnedDialogs();
    setSelectedSourceId(null);
    setInstalledStatusFilter(null);
    setInstalledExpanded(false);
    setAgentDialog(null);
    setPendingAgentEditId(null);
    if (ownedShare.openKind !== null) ownedShare.close();
    if (selectedLocalAgentId !== null) closeEntryDetail();
  });
  // A Cloud sign-out or account switch invalidates shared rows outright; a
  // retained shared detail must not survive it the way it survives a
  // same-account filtered refresh (CAN-2779 review round 6). The latest
  // selected entry rides in a ref so the listener registers once.
  const selectedEntryForAccountRef = useRef<UnifiedPluginEntry | null>(null);
  useEffect(() => {
    selectedEntryForAccountRef.current = selectedEntry;
  }, [selectedEntry]);
  useEffect(() => {
    const handleAccountChanged = (): void => {
      detailSelectionGeneration.current += 1;
      setAddMarketplaceOpen(false);
      setPendingSourcePlugin(null);
      const current = selectedEntryForAccountRef.current;
      if (
        current &&
        (current.ref.type === 'shared-skill' ||
          current.ref.type === 'shared-collection' ||
          current.ref.type === 'shared-automation' ||
          current.ref.type === 'curated-automation' ||
          current.ref.type === 'shared-agent' ||
          current.ref.type === 'shared-plugin')
      ) {
        closeEntryDetail();
      }
      setRetainedDetail(null);
      setLinkedSharedSkill(null);
      setDetailNameOverride(null);
    };
    window.addEventListener(
      CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
      handleAccountChanged,
    );
    return (): void => {
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        handleAccountChanged,
      );
    };
  }, [closeEntryDetail]);

  // The curated automation catalog owns the one detail it has loaded. Keep
  // its selection on whichever curated automation is open, however the entry
  // was reached (a card, its Add, a deep link, or a related-item hop), and
  // release it when the detail closes.
  const selectedCuratedAutomationKey =
    selectedEntry?.ref.type === 'curated-automation'
      ? selectedEntry.ref.key
      : null;
  const {
    selectedKey: curatedAutomationSelectedKey,
    onSelectKey: selectCuratedAutomation,
    onClearDetail: clearCuratedAutomation,
  } = capabilityInventory.curatedAutomations;
  useEffect(() => {
    if (selectedCuratedAutomationKey === curatedAutomationSelectedKey) return;
    if (selectedCuratedAutomationKey === null) {
      clearCuratedAutomation();
    } else {
      selectCuratedAutomation(selectedCuratedAutomationKey);
    }
  }, [
    clearCuratedAutomation,
    curatedAutomationSelectedKey,
    selectCuratedAutomation,
    selectedCuratedAutomationKey,
  ]);

  const openAutomationInEditor = useCallback((activityId: string): void => {
    useNavigationStore.getState().openAutomationEdit({ activityId });
  }, []);

  // Escape leaves the detail sub-page only while nothing sits above it: the
  // shared overlay stack lets a dialog opened from inside the detail (add
  // flows, share modal) consume Escape first instead of unmounting the page.
  // It acts as Back, so a detail opened from an installed list returns there,
  // and a skill's edit page returns to the skill's detail (CAN-3485). As a
  // page layer it stays beneath a dialog that opened first, such as the
  // install review over a detail an install just landed on (CAN-3710).
  useOverlayEscape(
    selectedDetailPageEntryId !== null,
    (): void => {
      if (skillEditorOpen) {
        setSkillEditorEntryId(null);
        return;
      }
      navigateBackFromEntryDetail();
    },
    undefined,
    { layer: 'page' },
  );

  const selectTypeTab = (tab: CapabilityMarketplaceTabId): void => {
    setAddMarketplaceOpen(false);
    setPendingSourcePlugin(null);
    setSelectedSourceId(null);
    setInstalledStatusFilter(null);
    setInstalledExpanded(false);
    setFocusSection(null);
    setKindFilter(tab === 'all' ? null : tab);
    setFocusSection(null);
    setCategory(null);
    setSelectedSourceId(null);
  };
  const openMarketplacesView = (): void => selectTypeTab('sources');
  // The open detail's identity; its row's id can change under it (CAN-9920).
  const openedIdOf = (entry: UnifiedPluginEntry): string =>
    selectedEntryId ?? entry.id;
  // One prop wiring for both presentations: the inline sub-page (shell-owned
  // branches) and the dialog fallback (skill/MCP-owned branches) must stay
  // behaviorally identical, so they render from the same closure.
  const renderEntryDetail = (
    detailEntry: UnifiedPluginEntry,
    presentation: 'modal' | 'page',
  ): JSX.Element => (
    <PluginEntryDetail
      workflowActions={workflowActions}
      relatedEntries={entries}
      publisherSkills={publisherSkills.skills}
      key={`${openedIdOf(detailEntry)}:${entryDetailIntent}:${entryDetailNonce}`}
      entry={detailEntry}
      onOpenMarketplaceSource={
        marketplaceSourcesAvailable
          ? (sourceId): void => {
              closeEntryDetail();
              setKindFilter('sources');
              openMarketplaceSource(sourceId);
            }
          : undefined
      }
      presentation={presentation}
      initialIntent={entryDetailIntent === 'view' ? 'view' : 'add'}
      {...(canAddOfficialCodex
        ? {
            officialCodexAdd: {
              refresh: refreshMarketplaces,
              startNow: entryDetailIntent === 'add',
            },
          }
        : {})}
      mcpTarget={
        mcpNavigation?.entryId === selectedEntryId
          ? mcpNavigation.target
          : undefined
      }
      shareAction={marketplaceShareAction(
        entryShareStates.get(detailEntry.id),
        (): void => handleShareEntry(detailEntry),
      )}
      preferCatalogDetail={browseGroups.some(
        (group) =>
          group.id === 'suggested' &&
          group.entries.some((entry) => entry.id === detailEntry.id),
      )}
      marketplaces={marketplaces}
      mcpServers={servers}
      mcpAuthDefault={mcpAuthDefault}
      accountConnectionsAvailable={accountConnectionsAvailable}
      accountSignIn={accountRequests.detailSignIn}
      sharedCollectionEditAvailable={isFeatureSurfaceAvailable(
        capabilities,
        'marketplace-shared-collection-edit',
      )}
      curatedMcpServers={curatedMcpServers}
      localCollections={capabilityInventory.localCollections}
      sharedCollections={capabilityInventory.sharedCollections}
      sharedSkills={detailSharedSkills}
      pipelines={capabilityInventory.pipelines}
      automationActivities={capabilityInventory.automationActivities}
      curatedAutomations={capabilityInventory.curatedAutomations}
      onOpenAutomation={openAutomationInEditor}
      localAgents={localAgentDefinitions}
      localAgentsLoading={localAgentsLoading}
      localAgentsError={localAgentsError}
      onRetryLocalAgents={() => void refreshLocalAgents()}
      onEditLocalAgent={(agent): void =>
        openAgentDialog({ mode: 'edit', agentId: agent.id })
      }
      onDeleteLocalAgent={(agent): void =>
        openAgentDialog({ mode: 'delete', agentId: agent.id })
      }
      sharedAgents={capabilityInventory.sharedAgents}
      sharedPlugins={capabilityInventory.sharedPlugins}
      ownSharedPlugins={capabilityInventory.ownSharedPlugins}
      sharedBlueprints={capabilityInventory.sharedBlueprints}
      providerConnectors={providerConnectors ?? []}
      providerConnectorsLoading={providerConnectorsLoading}
      onProviderConnectorsChanged={refreshProviderConnectors}
      // A page leaves to where it was opened from (a delete, a related
      // navigation): the list, or the management section that opened it.
      onClose={
        presentation === 'page' ? navigateBackFromEntryDetail : closeEntryDetail
      }
      onOpenEntry={(requestedEntryId, intent = 'view') => {
        const requested = entries.find(
          (entry) => entry.id === requestedEntryId,
        );
        if (requested?.ref.type === 'curated-pipeline') {
          selectEntry(requested, false);
          return;
        }
        const targetId =
          requested?.ref.type === 'plugin-skill'
            ? requested.bundledBy?.entryId
            : requestedEntryId;
        if (targetId === undefined) return;
        const entryId = visibleEntryId(targetId, publisherSkills.skills);
        // No-op while a detail page is already open; captures when a
        // dialog-owned detail hops to a page-owned related entry.
        captureDetailReturnScrollTop();
        setEntryDetailStack((prev) =>
          detailEntry.id === entryId
            ? prev
            : [...prev, openedIdOf(detailEntry)],
        );
        setSelectedEntryId(entryId);
        setEntryDetailIntent(intent);
      }}
      onOpenPipeline={(target) => {
        const returnToEntryContext = {
          entryId: openedIdOf(detailEntry),
          stack: entryDetailStack,
          ...(entryDetailPipelineReturn
            ? { pipelineReturn: entryDetailPipelineReturn }
            : {}),
          ...(entryDetailFromInstalled ? { fromInstalled: true } : {}),
          marketplace: entryDetailBrowseReturn ?? currentDetailReturn,
        };
        closeEntryDetail();
        useNavigationStore.getState().openPipelineEdit({
          ...target,
          returnToEntryContext,
        });
      }}
      returnToMarketplace={{
        query,
        tab: activeTypeTab,
        ...(category ? { category } : {}),
      }}
      onDisplayNameChange={(name): void => {
        const displayName = marketplaceTitleCase(name);
        // Bail out on identical content so repeated reports cannot feed a
        // render loop through a fresh object identity.
        setDetailNameOverride((prev) =>
          prev && prev.id === detailEntry.id && prev.name === displayName
            ? prev
            : { id: detailEntry.id, name: displayName },
        );
      }}
      // A page's breadcrumb sits right above the title, so it shows no Back
      // (CAN-4261): leaving goes through the breadcrumb, the app's history,
      // or `onClose` after a delete. A dialog keeps Back for its own stack.
      onNavigateBack={
        presentation === 'page'
          ? undefined
          : entryDetailStack.length > 0
            ? (): void => {
                const previous = entryDetailStack[entryDetailStack.length - 1];
                setEntryDetailStack((prev) => prev.slice(0, -1));
                setSelectedEntryId(previous);
              }
            : entryDetailPipelineReturn
              ? (): void => {
                  const target = entryDetailPipelineReturn;
                  closeEntryDetail();
                  useNavigationStore.getState().openPipelineEdit(target);
                }
              : undefined
      }
      onServersChanged={refreshServers}
      installedSkills={skills}
      initialSkillFilePath={
        skillDetailFilePath?.entryId === detailEntry.id
          ? skillDetailFilePath.filePath
          : undefined
      }
      skillEditing={skillEditorEntryId === detailEntry.id}
      onSkillEditingChange={(editing): void =>
        setSkillEditorEntryId(editing ? detailEntry.id : null)
      }
      onInstalledSkillRenamed={(skill): void => {
        // Follow the renamed skill in place, keeping the detail's Back and
        // breadcrumb context.
        const renamed = installedSkillEntry(skill.sourceId, skill.name);
        setInstalledSkillDetailEntry(renamed);
        setSelectedEntryId(renamed.id);
      }}
      onOpenAccountSettings={onOpenAccountSettings}
      onLocalCollectionsChanged={capabilityInventory.refreshLocalCollections}
      onSharedSkillsChanged={capabilityInventory.refreshSharedSkills}
      onSharedCollectionsChanged={capabilityInventory.refreshSharedCollections}
      onSharedResourceUnshared={capabilityInventory.removeSharedResource}
    />
  );

  const handleAddMarketplaceFromSkills = (repo: string): void => {
    setMarketplaceInitialRepo(repo);
    setAddMarketplaceOpen(true);
  };

  const showLoading =
    (loading ||
      skillsLoading ||
      mcpLoading ||
      capabilityInventory.loading ||
      publisherSkills.loading) &&
    entries.length === 0;
  // A failed local load is never shown as an empty inventory, and never
  // hides the shared agents that did load.
  const showLocalAgentsError =
    localAgentsError !== null &&
    (kindFilter === null || kindFilter === 'agent');
  const inventoryError = [
    skillsError ? `Skills: ${skillsError}` : null,
    mcpError ? `MCP servers: ${mcpError}` : null,
    capabilityInventory.error,
  ]
    .filter((message): message is string => message !== null)
    .join('\n');
  // Early access: every source that failed, in one notice. Sources that
  // failed for the same reason (usually the Cloud not being set up) are named
  // together rather than repeating the raw error once per source.
  const inventoryErrorSummary = summarizeLoadErrors([
    ...(skillsError ? [{ source: 'Skills', message: skillsError }] : []),
    ...(mcpError ? [{ source: 'MCP servers', message: mcpError }] : []),
    ...capabilityInventory.loadErrors,
  ]);

  // Entity-type level of a detail page's breadcrumb (CAN-3484). It leads to
  // the list of that type: the matching management section when the detail
  // was reached from an installed list, otherwise the Marketplace narrowed to
  // that type tab. The search and category are cleared so the crumb always
  // lands on the full list; Back is what returns to the search that led here.
  const selectedEntryKindFilter = selectedEntry
    ? marketplaceTabForKind(selectedEntry.kind)
    : null;
  const openInstalledFromDetail = (
    section: PluginsManagementSectionId,
  ): void => {
    closeEntryDetail();
    closeBrowseGroup();
    applyBrowseDestination(marketplaceManagementDestination(section));
  };
  const openEntryTypeFromDetail = (): void => {
    if (selectedEntryKindFilter === null) return;
    if (entryDetailFromInstalled) {
      closeEntryDetail();
      closeBrowseGroup();
      applyBrowseDestination({
        query: '',
        tab: selectedEntryKindFilter,
        focusSection: 'installed',
        installedExpanded: true,
      });
      return;
    }
    detailReturnScrollTopRef.current = 0;
    closeEntryDetail();
    closeBrowseGroup();
    setQuery('');
    setCategory(null);
    setKindFilter(
      selectedEntryKindFilter === 'all' ? null : selectedEntryKindFilter,
    );
  };
  // A requested curated pipeline preview (App Advisor) opens once the
  // catalog is available here.
  const pendingCuratedPipelinePreviewKey = useNavigationStore(
    (state) => state.pendingCuratedPipelinePreviewKey,
  );
  const selectCuratedPipeline = capabilityInventory.curated?.onSelectKey;
  // The request waits for the catalog, as it did on the Pipelines page.
  const { curatedReady } = capabilityInventory;
  useEffect(() => {
    if (
      !pendingCuratedPipelinePreviewKey ||
      !selectCuratedPipeline ||
      !curatedReady
    ) {
      return;
    }
    useNavigationStore.getState().consumeCuratedPipelinePreview();
    selectCuratedPipeline(pendingCuratedPipelinePreviewKey);
  }, [curatedReady, pendingCuratedPipelinePreviewKey, selectCuratedPipeline]);
  // A template keeps the launch on/off preference the Pipelines list's
  // template preview owned before Workflows › Library replaced that list.
  const [curatedTemplateToggling, setCuratedTemplateToggling] = useState(false);
  const selectedCuratedTemplateId =
    capabilityInventory.curated?.selectedKey !== null &&
    capabilityInventory.curated?.selectedKey !== undefined
      ? curatedPipelineId(capabilityInventory.curated.selectedKey)
      : null;
  const { disabledPipelineIds, setPipelineEnabled } = capabilityInventory;
  const curatedTemplateAvailability =
    selectedCuratedTemplateId !== null
      ? {
          enabled: !disabledPipelineIds.has(selectedCuratedTemplateId),
          pending: curatedTemplateToggling,
          onChange: (enabled: boolean): void => {
            setCuratedTemplateToggling(true);
            void setPipelineEnabled(selectedCuratedTemplateId, enabled).finally(
              () => setCuratedTemplateToggling(false),
            );
          },
        }
      : undefined;
  const curatedPipelineBreadcrumbTitle =
    capabilityInventory.curated?.selectedKey !== null &&
    capabilityInventory.curated?.selectedKey !== undefined
      ? (capabilityInventory.curated.detail?.name ??
        capabilityInventory.curated.rows.find(
          (row) => row.key === capabilityInventory.curated?.selectedKey,
        )?.name ??
        capabilityInventory.curated.selectedKey)
      : null;
  const openCuratedPipelineType = (): void => {
    capabilityInventory.curated?.onBack();
    closeBrowseGroup();
    setQuery('');
    setCategory(null);
    setKindFilter('workflow');
  };

  // A breadcrumb (entry detail or category page) needs the taller bar; the
  // root Marketplace keeps the shared 40px so its title stays on the
  // sidebar's Search row, which the Suggested E2E test pins.
  const titlebarHasBreadcrumb = Boolean(
    (selectedEntryUsesDetailPage && selectedEntry) ||
    sourceDetailOpen ||
    activeBrowseGroup,
  );
  const mcpDetailShown =
    selectedEntryUsesDetailPage &&
    (selectedEntry?.ref.type === 'local-mcp' ||
      selectedEntry?.ref.type === 'curated-mcp');
  // Repair starts with this page's device server chosen, when it lists it.
  const mcpPageServerIds = !mcpDetailShown
    ? []
    : selectedEntry?.ref.type === 'local-mcp'
      ? [selectedEntry.ref.serverId]
      : (selectedEntry?.integration?.connections ?? [])
          .filter((connection) => connection.binding === 'device')
          .map((connection) => connection.serverId);
  const mcpPageServerId =
    mcpPageServerIds.length === 1 ? (mcpPageServerIds[0] ?? null) : null;
  // The margin keeps a notice scrolled into view clear of the pinned titlebar.
  const mcpCleanupNotice = mcpDeleteCleanup.notice ? (
    <div ref={mcpCleanupNoticeRef} className="scroll-mt-12">
      <McpDeleteCleanupNotice
        client={sourceClient}
        notice={mcpDeleteCleanup.notice}
        onDismiss={mcpDeleteCleanup.dismiss}
      />
    </div>
  ) : null;

  return (
    <div
      ref={pageScrollRef}
      className="marketplace-page-scroll page-scroll-gutter h-full w-full overflow-y-auto"
      onScroll={(event): void => {
        pendingScrollTopRef.current = event.currentTarget.scrollTop;
        if (scrollWriteTimerRef.current !== null)
          clearTimeout(scrollWriteTimerRef.current);
        scrollWriteTimerRef.current = setTimeout(
          flushScrollTop,
          SCROLL_PRESENTATION_WRITE_DELAY_MS,
        );
      }}
      data-testid="page-plugins"
      data-tall-titlebar={titlebarHasBreadcrumb ? 'true' : undefined}
    >
      {/*
        Pinned: the page root is the only vertical scroller, so without the
        bar staying put the breadcrumb ("Customize > Productivity", or an
        entry's trail) scrolls away with the first screen of a long category
        or detail page and the way back disappears with it. The pinned bar is
        opaque and carries the bottom hairline that fades in once the page has
        scrolled; `z-20` keeps it above the list's own stacking.

        With a breadcrumb the bar is 46px rather than the shared 40px: the
        breadcrumb keeps the sidebar's 9px top inset so it stays on the
        sidebar controls' line, and gets the same 9px below it before the
        divider. The page content under it pulls up by the 6px difference so
        the category and detail headings sit exactly where the root
        Marketplace heading sits.
      */}
      <PageTitlebar
        pinned
        scrolled={pageScrolled}
        height={titlebarHasBreadcrumb ? 'breadcrumb' : 'bar'}
        className="z-20"
        testId="plugins-page-titlebar"
      >
        {selectedEntryUsesDetailPage && selectedEntry ? (
          <div
            className="flex h-full items-start pl-2.25 pt-2.25"
            data-testid="plugins-entry-detail-titlebar"
          >
            <div className="electron-no-drag min-w-0">
              <CustomizeBreadcrumbs
                testId="plugins-entry-detail-breadcrumbs"
                items={[
                  {
                    key: 'root',
                    label: CUSTOMIZE_LABEL,
                    testId: 'plugins-entry-detail-breadcrumb-root',
                    onSelect: (): void => {
                      if (activeBrowseGroup) {
                        detailReturnScrollTopRef.current =
                          browseScrollTopRef.current;
                      }
                      closeEntryDetail();
                      if (selectedSourceId) setSelectedSourceId(null);
                      closeBrowseGroup();
                    },
                  },
                  ...(selectedSourceId
                    ? [
                        {
                          key: 'sources',
                          label: 'Marketplaces',
                          testId: 'plugins-entry-detail-breadcrumb-sources',
                          onSelect: (): void => {
                            closeEntryDetail();
                            setSelectedSourceId(null);
                          },
                        },
                        {
                          key: 'source',
                          label: selectedSource?.name ?? 'Marketplace',
                          privateLabel: true,
                          testId: 'plugins-entry-detail-breadcrumb-source',
                          onSelect: closeEntryDetail,
                        },
                      ]
                    : []),
                  ...(entryDetailFromInstalled
                    ? [
                        {
                          key: 'installed',
                          label: 'Installed',
                          testId: 'plugins-entry-detail-breadcrumb-installed',
                          onSelect: (): void =>
                            openInstalledFromDetail('installed'),
                        },
                      ]
                    : activeBrowseGroup
                      ? [
                          {
                            key: 'category',
                            label: activeBrowseGroup.title,
                            testId: 'plugins-entry-detail-breadcrumb-category',
                            onSelect: closeEntryDetail,
                          },
                        ]
                      : []),
                  {
                    key: 'type',
                    label: marketplaceEntityTypeLabel(selectedEntry.kind),
                    testId: 'plugins-entry-detail-breadcrumb-type',
                    entryKind: selectedEntry.kind,
                    ...(selectedEntryKindFilter === null
                      ? {}
                      : { onSelect: openEntryTypeFromDetail }),
                  },
                  ...(skillEditorOpen
                    ? [
                        {
                          key: 'entry',
                          label: selectedEntry.name,
                          title: selectedEntry.name,
                          shrink: true,
                          testId: 'plugins-entry-detail-breadcrumb-entry',
                          onSelect: (): void => setSkillEditorEntryId(null),
                        },
                        {
                          key: 'edit',
                          label: 'Edit',
                          testId: 'plugins-entry-detail-breadcrumb-edit',
                        },
                      ]
                    : [
                        {
                          key: 'current',
                          label: selectedEntry.name,
                          testId: 'plugins-entry-detail-breadcrumb-current',
                        },
                      ]),
                ]}
              />
            </div>
          </div>
        ) : sourceDetailOpen ? (
          <div
            className="flex h-full items-start pl-2.25 pt-2.25"
            data-testid="marketplace-source-titlebar"
          >
            <div className="electron-no-drag min-w-0">
              <CustomizeBreadcrumbs
                testId="marketplace-source-breadcrumbs"
                items={[
                  {
                    key: 'root',
                    label: CUSTOMIZE_LABEL,
                    testId: 'marketplace-source-breadcrumb-root',
                    onSelect: (): void => {
                      setSelectedSourceId(null);
                      setKindFilter(null);
                    },
                  },
                  {
                    key: 'sources',
                    label: 'Marketplaces',
                    testId: 'marketplace-source-breadcrumb-sources',
                    onSelect: closeMarketplaceSource,
                  },
                  {
                    key: 'current',
                    label: selectedSource?.name ?? 'Marketplace',
                    testId: 'marketplace-source-breadcrumb-current',
                    privateLabel: true,
                  },
                ]}
              />
            </div>
          </div>
        ) : activeBrowseGroup ? (
          <div
            className="flex h-full items-start pl-2.25 pt-2.25"
            data-testid="plugins-category-titlebar"
          >
            <div className="electron-no-drag min-w-0">
              <CustomizeBreadcrumbs
                testId="plugins-category-breadcrumbs"
                items={[
                  {
                    key: 'root',
                    label: CUSTOMIZE_LABEL,
                    testId: 'plugins-category-breadcrumb-root',
                    onSelect: closeBrowseGroup,
                  },
                  {
                    key: 'current',
                    label: activeBrowseGroup.title,
                    testId: 'plugins-category-breadcrumb-current',
                  },
                ]}
              />
            </div>
          </div>
        ) : null}
      </PageTitlebar>
      <PageContent bottomInset="spacious" stack>
        {selectedEntryUsesDetailPage && selectedEntry ? (
          <div data-testid="plugins-entry-detail-page" className="-mt-1.5">
            {/* A remount can restore the MCP detail the user left mid-delete. */}
            {mcpDeleteCleanup.notice &&
            (selectedEntry.ref.type === 'local-mcp' ||
              selectedEntry.ref.type === 'curated-mcp') ? (
              <div className="pb-4">{mcpCleanupNotice}</div>
            ) : null}
            {renderEntryDetail(selectedEntry, 'page')}
          </div>
        ) : sourceDetailOpen && selectedSourceId !== null ? (
          <div data-testid="marketplace-source-page" className="-mt-1.5">
            <>
              {mcpCleanupNotice}
              <ErrorBanner
                errorSource="plugins-page-source-navigation"
                error={sourceNavigationError}
              />
              <MarketplaceSourceDetail
                state={marketplaceSources}
                onBulkStateChange={setSourceBulkState}
                sourceId={selectedSourceId}
                onNavigateBack={closeMarketplaceSource}
                onOpenSource={openMarketplaceSource}
                breadcrumbs={null}
                filters={sourcePluginFilters}
                onFiltersChange={setSourcePluginFilters}
                canOpenPlugin={(sourceId, pluginKey) =>
                  sourcePluginEntry(sourceId, pluginKey) !== undefined
                }
                onOpenPlugin={(sourceId, pluginKey) => {
                  const entry = sourcePluginEntry(sourceId, pluginKey);
                  if (entry) selectEntry(entry, false);
                }}
              />
            </>
          </div>
        ) : activeBrowseGroup ? (
          <div
            data-testid="plugins-category-page"
            className="flex flex-col -mt-1.5 gap-4"
          >
            <PageHeader
              title={activeBrowseGroup.title}
              description={`Browse all ${activeBrowseGroup.title.toLowerCase()} capabilities.`}
            />
            {mcpCleanupNotice}

            <PageSearchRow className="">
              <MarketplaceSearchField
                inputRef={categorySearchInputRef}
                value={categoryQuery}
                onChange={setCategoryQuery}
                onEscapeEmpty={closeBrowseGroup}
                ariaLabel={`Search ${activeBrowseGroup.title}`}
                clearAriaLabel={`Clear ${activeBrowseGroup.title} search`}
                testId="plugins-category-search"
                clearTestId="plugins-category-search-clear"
              />
            </PageSearchRow>

            <div>
              <PluginsDiscoveryList
                sections={[
                  {
                    id: 'category-page',
                    title: '',
                    entries: categoryPageEntries,
                  },
                ]}
                selectedEntryId={selectedEntryId}
                onSelectEntry={handleSelectEntry}
                onAddEntry={handleAddEntry}
                entryShareStates={entryShareStates}
                onShareEntry={handleShareEntry}
                onConnectEntry={handleAddEntry}
                onOpenEntryId={handleOpenEntryId}
                emptyMessage="Nothing matches your search."
              />
            </div>
          </div>
        ) : discoveryEnabled && sourcesVisible ? (
          // New Customize (CAN-6814): Marketplaces is its own page, opened
          // from the Filter menu and from the old tab's links.
          <>
            {mcpCleanupNotice}
            <MarketplacesManagePage
              state={marketplaceSources}
              back={{
                label: CUSTOMIZE_LABEL,
                onClick: () => selectTypeTab('all'),
              }}
              onAddMarketplace={
                canAddMarketplace
                  ? (): void => setAddMarketplaceOpen(true)
                  : undefined
              }
              onOpenSource={openMarketplaceSource}
              removeConfirmation={marketplaceSourceRemoveConfirmation}
            />
          </>
        ) : (
          <Stack gap="section">
            <div className="flex flex-col gap-0">
              <PageHeader
                title={CUSTOMIZE_LABEL}
                // New Customize has no subheader; each status explains itself in its menu.
                description={
                  discoveryEnabled ? undefined : CUSTOMIZE_SECTION_SUBTITLE
                }
                actions={
                  <PluginsAddCustomMenu
                    onAddMarketplace={
                      canAddMarketplace
                        ? (): void => setAddMarketplaceOpen(true)
                        : undefined
                    }
                    onAddMcpServer={() => setMcpDialogOpen(true)}
                    onInstallSkillsFromGitHub={() => setAddSkillsOpen(true)}
                    onCreateCustomSkill={() => setCreateSkillOpen(true)}
                    onCreateAgent={(): void =>
                      openAgentDialog({ mode: 'create' })
                    }
                  />
                }
              />

              {mcpCleanupNotice}
              {(sourceNavigationError || installedStatusError) && (
                <Stack gap="tight">
                  <ErrorBanner
                    errorSource="plugins-page-source-navigation"
                    className=""
                    error={sourceNavigationError}
                  />
                  <ErrorBanner
                    errorSource="plugins-page-installed-status"
                    className=""
                    error={installedStatusError}
                  />
                </Stack>
              )}
            </div>

            {/* Marketplace controls and results use the full shared page width,
            matching the other top-level utility pages. */}
            <div
              className={
                showingSources
                  ? 'flex flex-col gap-6'
                  : discoveryEnabled
                    ? 'flex flex-col gap-3'
                    : 'flex flex-col gap-0'
              }
            >
              <div className="flex flex-col gap-4">
                <CustomizeModeTabs
                  value={activeTypeTab}
                  onChange={(tab) => selectTypeTab(tab)}
                />

                {/* The search sits under the tabs it searches within, as the
              page's toolbar. */}
                {!showingSources && (
                  <CustomizeSearchRow
                    tab={activeTypeTab}
                    tabs={typeTabs}
                    onTabChange={selectTypeTab}
                    search={{
                      inputRef: searchInputRef,
                      value: query,
                      onChange: (value) => {
                        setAddMarketplaceOpen(false);
                        setPendingSourcePlugin(null);
                        setQuery(value);
                        setFocusSection(null);
                      },
                      onEscapeEmpty: () => setCategory(null),
                      ariaLabel: `Search ${CUSTOMIZE_LABEL}`,
                      clearAriaLabel: `Clear ${CUSTOMIZE_LABEL} search`,
                      testId: 'plugins-search',
                      clearTestId: 'plugins-search-clear',
                    }}
                    installedStatusFilter={
                      effectiveInstalledStatusFilter(
                        activeTypeTab,
                        installedStatusFilter ?? undefined,
                        CUSTOMIZE_SUPPORTED_UPDATE_KINDS,
                      ) ?? null
                    }
                    onInstalledStatusFilterChange={(value) => {
                      setInstalledStatusFilter(value);
                      setFocusSection(null);
                    }}
                    workflowFilters={{
                      values: pipelineFilterValues,
                      onChange: setPipelineFilterValues,
                    }}
                    discovery={{
                      appName: brand.displayName,
                      onFiltersChanged: () => setFocusSection(null),
                      ...(harnessToConnect !== undefined
                        ? {
                            onAddHarness: () =>
                              useNavigationStore
                                .getState()
                                .openSettings('harnesses', {
                                  scrollTo:
                                    HARNESS_PROVIDER_ROW_TEST_IDS[
                                      harnessToConnect
                                    ],
                                }),
                          }
                        : {}),
                      ...(marketplaceSourcesAvailable
                        ? { onManageMarketplaces: openMarketplacesView }
                        : {}),
                    }}
                  />
                )}
              </div>

              {showingSources ? (
                <div data-testid="plugins-marketplace-sources">
                  <MarketplaceSourcesList
                    state={marketplaceSources}
                    onOpenSource={openMarketplaceSource}
                    removeConfirmation={marketplaceSourceRemoveConfirmation}
                    addAction={
                      canAddMarketplace ? (
                        <Button
                          size="compact"
                          data-testid="marketplace-sources-add"
                          onClick={() => setAddMarketplaceOpen(true)}
                        >
                          Add marketplace
                        </Button>
                      ) : undefined
                    }
                  />
                </div>
              ) : (
                <Stack gap="group" data-testid="plugins-results-scroll">
                  <div className="flex flex-col gap-0">
                    <ErrorBanner errorSource="plugins-page" error={error} />
                    {inventoryErrorSummary && (
                      <Notice
                        errorSource="plugins-load-error"
                        className=""
                        intent="destructive"
                        title={inventoryErrorSummary.title}
                        data-testid="plugins-load-error"
                      >
                        {inventoryErrorSummary.message}
                      </Notice>
                    )}
                  </div>
                  {publisherSkills.error ? (
                    <Notice
                      errorSource="publisher-skills-error"
                      className=""
                      intent="destructive"
                      data-testid="publisher-skills-error"
                      actions={
                        <NoticeButton
                          onClick={() => void publisherSkills.refresh()}
                        >
                          Try again
                        </NoticeButton>
                      }
                    >
                      Couldn't load publisher skills.
                    </Notice>
                  ) : null}

                  {showLocalAgentsError && (
                    <Notice
                      errorSource="plugins-local-agents-error"
                      className=""
                      intent="destructive"
                      data-testid="plugins-local-agents-error"
                      actions={
                        <NoticeButton onClick={() => void refreshLocalAgents()}>
                          Try again
                        </NoticeButton>
                      }
                    >
                      Couldn't load your model presets.
                    </Notice>
                  )}

                  {/* The parent keeps this 16px under the page search row. */}
                  <Stack gap="section">
                    <div>
                      <ErrorBanner
                        errorSource="plugins-page-skill-updates"
                        errorRecordingDisabled={skillUpdates.errorRecorded}
                        error={skillUpdates.error}
                      />
                      <ErrorBanner
                        errorSource="plugins-page-collection-action"
                        error={collectionActionError}
                        blockMessageFromReplay
                      />
                      <ErrorBanner
                        errorSource="plugins-page-harness-install"
                        error={harnessRetryError}
                        blockMessageFromReplay
                      />
                      {harnessCatchUp.state !== undefined && (
                        <div className="pb-3">
                          <HarnessCatchUpNotice
                            state={harnessCatchUp.state}
                            onAdd={harnessCatchUp.add}
                            onDismiss={harnessCatchUp.dismiss}
                          />
                        </div>
                      )}
                      <div
                        title={mcpConnectErrorCodeTitle(mcpBannerErrorCode)}
                        data-mcp-error-code={mcpBannerErrorCode ?? undefined}
                      >
                        <ErrorBanner
                          errorSource="plugins-page-mcp"
                          error={mcpBannerError}
                          blockMessageFromReplay
                        />
                      </div>
                      <CustomizeTabSections
                        mcpNeedsYou={mcpNeedsYou}
                        brandName={brand.displayName}
                        tab={activeCatalogTab}
                        entries={listedEntries}
                        defaultHarness={defaultHarness}
                        query={deferredQuery}
                        onClearSearch={() => {
                          setQuery('');
                          setFocusSection(null);
                          searchInputRef.current?.focus();
                        }}
                        installedInventory={
                          error ||
                          skillsError ||
                          mcpError ||
                          capabilityInventory.installedInventory === 'error'
                            ? 'error'
                            : // New Customize: an installed-items change
                              // reloads the catalog in the background; the
                              // rows on screen stay until it lands.
                              (loading && !(discoveryEnabled && cache)) ||
                                skillsLoading ||
                                mcpLoading ||
                                capabilityInventory.installedInventory ===
                                  'loading'
                              ? 'loading'
                              : 'ready'
                        }
                        loading={
                          showLoading ||
                          (kindFilter === 'agent' && localAgentsLoading)
                        }
                        ownershipAvailable={
                          ownershipAvailable && !!capabilityInventory.viewerId
                        }
                        supportedUpdateKinds={CUSTOMIZE_SUPPORTED_UPDATE_KINDS}
                        pipelineFilters={pipelineFilters}
                        pipelineCategory={category}
                        suggestedNames={suggestedNames}
                        agentsAvailable
                        projectTemplatesAvailable
                        mcpSharedEntryIds={mcpSharedEntryIds}
                        McpServerLogoComponent={McpServerLogo}
                        contextKey={JSON.stringify([
                          shareScopingContext,
                          capabilityInventory.viewerId,
                          installedStatuses.sourceKey,
                        ])}
                        selectedEntryId={selectedEntryId}
                        onSelectEntry={handleSelectEntry}
                        onEditEntry={handleEditEntry}
                        onAddEntry={handleAddEntry}
                        onConnectEntry={handleAddEntry}
                        onRetryHarnessInstall={
                          canRetryHarnessInstall
                            ? handleRetryHarnessInstall
                            : undefined
                        }
                        onOpenEntryId={handleOpenEntryId}
                        entryShareStates={entryShareStates}
                        onShareEntry={handleShareEntry}
                        onExpandBrowseGroup={(id) =>
                          openBrowseGroup(
                            id.startsWith('category-')
                              ? `category-${id.slice(9)}`
                              : 'suggested',
                          )
                        }
                        collectionUpdateSummaries={collectionSummaries}
                        onCreateCollection={
                          canCreateCollection ? openCollectionCreate : undefined
                        }
                        onEditCollection={
                          pendingCollectionScope === collectionScope
                            ? undefined
                            : editCollection
                        }
                        onDuplicateCollection={
                          pendingCollectionScope === collectionScope
                            ? undefined
                            : duplicateCollection
                        }
                        onUpdateEntry={handleUpdateEntry}
                        onUpdateFailures={skillUpdates.reportFailures}
                        workflowActions={workflowActions}
                        mcpRowActions={mcpRowActions}
                        onRetryInventory={() => {
                          void useAutomationsStore.getState().hydrate();
                          void reloadMarketplaces();
                          void refreshSkills();
                          installedStatuses.refresh();
                          void refreshServers();
                          void capabilityInventory.refreshPipelines();
                          void refreshCollectionList().catch(() => {
                            setCollectionActionError(
                              'Could not refresh the collection inventory.',
                            );
                          });
                          capabilityInventory.refreshOwnedShares();
                        }}
                        entryStatus={entryStatus}
                        renderSharedActions={renderRowUnshare}
                        installedStatusFilter={
                          installedStatusFilter ?? undefined
                        }
                        installedStatusInventory={
                          installedStatuses.state.kind === 'unsupported'
                            ? 'unavailable'
                            : installedStatuses.state.kind
                        }
                        installedStatusSnapshot={installedStatusSnapshot}
                        onInstalledStatusSnapshotChange={
                          setInstalledStatusSnapshot
                        }
                        installedExpanded={installedExpanded}
                        onInstalledExpandedChange={setInstalledExpanded}
                        focusSection={focusSection}
                        focusPending={
                          capabilityInventory.ownedSharesLoading ||
                          capabilityInventory.loading
                        }
                        onFocusSectionSettled={() => setFocusSection(null)}
                        browseActions={
                          <div className="flex flex-wrap items-center gap-3">
                            <PluginsPipelineFilters
                              values={pipelineFilterValues}
                              onChange={setPipelineFilterValues}
                            />
                            <RefreshButton
                              dataTestId="plugins-pipelines-refresh"
                              ariaLabel="Refresh workflows"
                              busy={pipelinesRefreshBusy}
                              onClick={handleRefreshPipelines}
                            />
                          </div>
                        }
                        emptyMessage="Nothing here yet. Use Add to bring in your own."
                        emptyState={
                          kindFilter === 'collection' ? (
                            <EmptyState
                              title="No collections yet"
                              subtitle="Group skills, plugins, and MCP servers so a chat or workflow can pick them up together."
                              action={
                                <Button
                                  size="compact"
                                  data-testid="plugins-collections-empty-create"
                                  disabled={!canCreateCollection}
                                  onClick={openCollectionCreate}
                                >
                                  Add collection
                                </Button>
                              }
                            />
                          ) : kindFilter === 'agent' &&
                            !showLocalAgentsError ? (
                            <EmptyState
                              title="No model presets yet"
                              subtitle="Create a model preset to reuse a model, instructions, and plugins in chats and workflows."
                              action={
                                <Button
                                  size="compact"
                                  data-testid="plugins-agents-empty-create"
                                  onClick={() =>
                                    openAgentDialog({ mode: 'create' })
                                  }
                                >
                                  New model preset
                                </Button>
                              }
                            />
                          ) : kindFilter === 'workflow' && !inventoryError ? (
                            <EmptyState
                              title="No workflows yet"
                              subtitle="Run an agent or a workflow on a schedule. Workflows you create or add show up here."
                              action={
                                <Button
                                  size="compact"
                                  data-testid="plugins-automations-empty-open"
                                  onClick={() =>
                                    useNavigationStore
                                      .getState()
                                      .navigate('automations')
                                  }
                                >
                                  Open Workflows
                                </Button>
                              }
                            />
                          ) : undefined
                        }
                      />
                    </div>
                    {kindFilter === 'workflow' && (
                      <PipelineCatalogStatus
                        curated={
                          curatedEnabled
                            ? capabilityInventory.curated
                            : undefined
                        }
                        sharedNextCursor={
                          pipelineFilters.source === 'all' ||
                          pipelineFilters.source === 'shared'
                            ? capabilityInventory.sharedPipelineNextCursor
                            : null
                        }
                        sharedLoadingMore={
                          capabilityInventory.sharedPipelinesLoadingMore
                        }
                        onLoadMoreShared={() =>
                          void capabilityInventory.loadMoreSharedPipelines()
                        }
                      />
                    )}
                    {kindFilter === 'workflow' && (
                      <AutomationCatalogStatus
                        curated={capabilityInventory.curatedAutomations}
                        sharedNextCursor={
                          capabilityInventory.sharedAutomationNextCursor
                        }
                        sharedLoadingMore={
                          capabilityInventory.sharedAutomationsLoadingMore
                        }
                        onLoadMoreShared={() =>
                          void capabilityInventory.loadMoreSharedAutomations()
                        }
                      />
                    )}
                  </Stack>
                </Stack>
              )}
            </div>
          </Stack>
        )}
        {/* Lines up with the shown column: a detail page's is centred and
            narrower. Empty, it takes no gap. */}
        <div
          className={
            selectedDetailPageEntryId !== null
              ? 'mx-auto w-full max-w-3xl empty:hidden'
              : 'empty:hidden'
          }
        >
          <McpRemovalRepair
            client={sourceClient}
            serverNames={mcpServerNames}
            pageServerId={mcpPageServerId}
            pageKey={customizeShownPageKey({
              entryId: selectedDetailPageEntryId,
              tab: activeTypeTab,
              sourceId: sourceDetailOpen ? selectedSourceId : null,
              categoryId: activeBrowseGroup?.id ?? null,
              marketplaces: discoveryEnabled && sourcesVisible,
              installed: installedExpanded,
            })}
          />
        </div>
      </PageContent>
      {capabilityInventory.curated && (
        <CuratedPipelinePreview
          breadcrumbsGap="group"
          breadcrumbs={
            curatedPipelineBreadcrumbTitle ? (
              <div className="min-w-0">
                <CustomizeBreadcrumbs
                  testId="plugins-curated-pipeline-breadcrumbs"
                  items={[
                    {
                      key: 'root',
                      label: CUSTOMIZE_LABEL,
                      testId: 'plugins-curated-pipeline-breadcrumb-root',
                      onSelect: capabilityInventory.curated.onBack,
                    },
                    {
                      key: 'type',
                      label: 'Workflows',
                      testId: 'plugins-curated-pipeline-breadcrumb-type',
                      onSelect: openCuratedPipelineType,
                    },
                    {
                      key: 'current',
                      label: curatedPipelineBreadcrumbTitle,
                      testId: 'plugins-curated-pipeline-breadcrumb-current',
                    },
                  ]}
                />
              </div>
            ) : undefined
          }
          catalog={{
            ...capabilityInventory.curated,
            launchAvailability: curatedTemplateAvailability,
            onOpenImported: (id) =>
              useNavigationStore
                .getState()
                .openPipelineEdit({ pipelineId: id, source: 'user' }),
          }}
        />
      )}

      {addMarketplaceOpen &&
        canAddMarketplace &&
        sourceClient.marketplaceSources && (
          <MarketplaceSourceAddDialog
            client={sourceClient.marketplaceSources}
            initialInput={marketplaceInitialRepo}
            onClose={() => {
              setAddMarketplaceOpen(false);
              setMarketplaceInitialRepo('');
            }}
            onComplete={async (result, isCurrent) => {
              await marketplaceSources.reload();
              if (!isCurrent()) return;
              setAddMarketplaceOpen(false);
              setMarketplaceInitialRepo('');
              applyBrowseDestination({ query: '', tab: 'sources' });
              setSelectedSourceId(result.sourceId);
            }}
          />
        )}

      {mcpDialogOpen && (
        <McpServerDialog
          serverId={null}
          curatedEntries={curatedMcpServers}
          onClose={() => setMcpDialogOpen(false)}
          onSaved={() => refreshServers()}
          onCreated={openCreatedCustomItem}
        />
      )}

      {mcpEditServerId !== null && (
        <McpServerDialog
          key={mcpEditServerId}
          serverId={mcpEditServerId}
          curatedEntries={curatedMcpServers}
          onClose={() => setMcpEditServerId(null)}
          onSaved={() => refreshServers()}
        />
      )}
      {mcpEditAccount !== null && (
        <McpServerDialog
          key={mcpEditAccount.id}
          serverId={null}
          accountConnection={mcpEditAccount}
          curatedEntries={curatedMcpServers}
          onClose={() => setMcpEditAccount(null)}
          onSaved={() => refreshServers()}
        />
      )}

      {accountRequests.dialogs}

      <AddSkillsModal
        isOpen={addSkillsOpen}
        onClose={() => setAddSkillsOpen(false)}
        onInstalled={refreshSkills}
        onAddMarketplace={handleAddMarketplaceFromSkills}
      />

      <CreateSkillModal
        isOpen={createSkillOpen}
        onClose={() => setCreateSkillOpen(false)}
        onSaved={async (savedName) => {
          setCreateSkillOpen(false);
          openCreatedCustomItem({
            kind: 'skill',
            sourceId: CUSTOM_SKILL_SOURCE_ID,
            name: savedName,
          });
          await refreshSkills();
        }}
      />
      {collectionEditor &&
        collectionEditor.context === collectionContextKey && (
          <CollectionModal
            key={`${collectionContextKey}/${collectionEditor.id}`}
            collectionId={collectionEditor.id}
            onClose={() => setCollectionEditor(null)}
            onSaved={async (): Promise<void> => {
              setCollectionEditor(null);
              await capabilityInventory.refreshLocalCollections();
            }}
            onUnknownCreate={(): void => {
              setUnknownCollectionCreates(
                (previous) =>
                  new Set([...Array.from(previous), collectionContextKey]),
              );
              if (currentCollectionContext.current === collectionScope)
                setCollectionActionError(
                  'The save outcome is unknown. Check the collection list on your desktop before creating another collection.',
                );
            }}
            onCreated={(collectionId): void =>
              openCreatedCustomItem({ kind: 'collection', collectionId })
            }
          />
        )}

      {(agentDialog?.mode === 'create' ||
        (agentDialog?.mode === 'edit' && agentDialogTarget)) && (
        <AgentModelModal
          agent={agentDialog.mode === 'edit' ? agentDialogTarget : null}
          existingAgents={localAgentDefinitions}
          onClose={() => setAgentDialog(null)}
          onSave={handleSaveAgent}
        />
      )}
      {agentDialog?.mode === 'delete' && agentDialogTarget && (
        <DeleteConfirmModal
          title="Delete model preset"
          message={<DeleteAgentMessage modelId={agentDialogTarget.id} />}
          confirmLabel="Delete model preset"
          pending={agentDeletePending}
          {...(agentDeleteRecorded
            ? {
                errorMessage: agentDeleteError,
                errorRecordingDisabled: true as const,
              }
            : {
                errorMessage: agentDeleteError,
                errorSource: 'plugins-agent-delete',
              })}
          onCancel={() => {
            if (agentDeletePending) return;
            setAgentDialog(null);
          }}
          onConfirm={() => handleConfirmDeleteAgent(agentDialogTarget.id)}
        />
      )}
      {ownedShare.shareModal}
      {pluginShareTarget && (
        <SharePluginModal
          pluginRef={pluginShareTarget.pluginRef}
          refKeys={pluginShareTarget.refKeys}
          name={pluginShareTarget.name}
          description={pluginShareTarget.description}
          onClose={() => setPluginShareTarget(null)}
        />
      )}
      {shareGateModal}
      {dispatchPipelineModal}
      {automationUpdate.pending && (
        <AutomationUpdateModal
          update={automationUpdate.pending}
          onClose={automationUpdate.clear}
        />
      )}

      {/* Dialog-owned branches remain over the browse/management surface. */}
      {selectedEntry &&
        !selectedEntryUsesDetailPage &&
        renderEntryDetail(selectedEntry, 'modal')}
    </div>
  );
}
