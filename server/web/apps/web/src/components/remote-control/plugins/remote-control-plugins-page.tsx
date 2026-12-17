'use client';

import { BusyLabel } from '@canopy/ui-shared/primitives/BusyLabel';
import type { CustomizeRowMenuItem } from '@canopy/ui-shared/components/CustomizeRowMenu';
import type { RemoteControlSharedResourceUnshare } from './remote-control-shared-unshare-action';

import { sharedDetailUnshare } from './shared-detail-unshare';

import type { InstalledItemUninstallTarget } from '@canopy/protocol/installed-items';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import {
  RemoteControlPipelinesHeader,
  RemoteControlPipelinesList,
} from './RemoteControlPipelinesContent';
import { FirstScreenRegion } from '@/components/first-screen/first-screen';

import {
  type ComponentProps,
  type JSX,
  type ReactNode,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  parseAccountMcpNavigation,
  resolveAccountMcpNavigation,
} from './account-mcp-navigation';
import { useSidebarSectionRoot } from '@canopy/ui-app/sidebar';
import { PluginsSectionRootContext } from './plugins-section-root';
import dynamic from 'next/dynamic';
import { useGuestGate } from '@/components/guest-gate';
import { currentGuestReturnPath } from '@/components/remote-control/sidebar/guest-sign-in';
import {
  Stack,
  Button,
  CuratedCatalogNotice,
  CenteredLoadingSpinner,
  CustomizeBreadcrumbs,
  DelayedLoadingPlaceholder,
  Fact,
  McpServerLogo,
  Notice,
  MarketplaceSearchField,
  PageSearchRow,
  NoticeButton,
  PageHeader,
  PluginsDiscoveryList,
  PluginsDiscoveryListLoading,
  PluginsPipelineFilters,
  Surface,
  SyncedInventoryPausedNotice,
} from '@canopy/ui-shared/components';
import {
  type RemoteControlCollectionRow,
  type RemoteControlMarketplaceRow,
  type RemoteControlMcpServerRow,
  type RemoteControlPipelineOrigin,
  type RemoteControlPipelineSummary,
  type RemoteControlSkillRow,
  projectRemoteControlPipelineMetadata,
} from '@canopy/protocol/remote-control/shell';
import type { PipelineApiItem, PipelineInfo } from '@canopy/protocol/pipelines';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/protocol/plugins';
import { curatedMcpDesktopOnly } from '@canopy/protocol/mcp-catalog';

import {
  customizeTabListsWorkflows,
  DEFAULT_PIPELINE_FILTERS,
  PIPELINE_FILTER_SOURCES,
  formatRelativeTime,
  marketplaceEntryInTab,
  marketplaceTypeTabs,
  pipelineFiltersActive as hasActivePipelineFilters,
  type MarketplaceKindFilter,
  type MarketplaceTypeTabId,
  type PluginsDiscoverySectionId,
  installedItemTargetKey,
} from '@canopy/ui-shared/lib';
import {
  CustomizeFirstLoadContinuity,
  CustomizeFirstLoadSpinner,
  CustomizeTabSections,
  CustomizeMcpVersions,
  McpAccountControls,
  type CustomizeTabSectionsProps,
  useCustomizeDiscoveryEnabled,
  type CustomizeInventoryState,
  buildMarketplaceBrowseGroups,
  filterMarketplaceEntries,
  marketplaceCategoryPageEntries,
  buildUnifiedPluginEntries,
  curatedCatalogFromMarketplaces,
  findAccountMcpRow,
  searchUnifiedEntries,
  unifiedEntryIdForRef,
  useOpenCreatedCustomItem,
  type RankedResults,
  type ProviderConnectorInput,
  type CustomizeWorkflowActions,
  type UnifiedMcpStatusInput,
  type UnifiedPluginEntry,
  type CustomizeMcpRowActions,
  type McpNeedsYouHost,
  type UnifiedPipelineInput,
} from '@canopy/ui-app/capability';
import { WORKFLOW_RUN_UNAVAILABLE_HERE } from '@canopy/ui-app/workflows';
import { useClientInstalledItemStatuses } from '@canopy/ui-app/installed-items';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';
import { resolveMarketplaceAddListing } from '@/lib/remote-control/marketplace-add-intent';
import {
  dispatchMarketplaceStatus,
  dispatchMarketplaceUninstall,
  marketplaceMutationTargets,
} from '@/lib/remote-control/marketplace-mutation-targets';
import {
  marketplaceActionInstallId,
  marketplaceCloudActionEntries,
  marketplaceStatusStates,
  stripUnprovenStatusAliases,
} from '@/lib/remote-control/marketplace-status-projection';
import { automationOwnedPipelineIds } from '@/lib/remote-control/pipeline-projection';
import { useRemoteControlToastStore } from '@/components/remote-control/notifications/remote-control-toast-context';
import {
  useMarketplaceComputer,
  useMarketplaceOverlay,
} from './marketplace-computer';
import {
  applyMarketplaceOverlay,
  marketplacePluginSessionInstalls,
  reconcileMarketplaceOverlay,
  type MarketplaceSessionOverlay,
} from './marketplace-session-overlay';
import { MCP_MANAGEMENT_REASONS } from '@canopy/ui-shared/lib/mcp-card-display';
import {
  remoteControlMcpGateReason,
  type RemoteControlMcpManagementGate,
} from './mcp-server-management-ports';
import {
  mcpHasMultipleTargets,
  mcpRowHasDeviceServer,
} from '@canopy/ui-shared/lib/mcp-row-health';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';
import type { SharedAutomationSummary } from '@canopy/protocol/automations';
import type { CuratedAutomationSummary } from '@canopy/protocol/automation-catalog';
import type {
  CuratedPipelineListResponse,
  CuratedPipelineSummary,
} from '@canopy/protocol/pipeline-catalog';
import type { SharedAgentSummary } from '@canopy/protocol/agents';
import type { SharedCollectionSummary } from '@canopy/protocol/collections';
import type { SharedPluginSummary } from '@canopy/protocol/plugins';
import type { SharedSkillSummary } from '@canopy/protocol/skills';
import {
  WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL_LOWER,
  type WorkspaceTemplateShareSummary,
} from '@canopy/protocol/workspace-templates';
import {
  dismissMcpCallbackFailure,
  McpConnectFailureText,
  mcpConnectFailure,
  useMcpCallbackFailure,
  useMcpCatalogRefresh,
  useAccountMcpConnectionStart,
  type AccountMcpConnectionTarget,
} from '@/components/remote-control/chat/AccountMcpConnection';
import { createAccountMcpStartRequests } from '@/lib/remote-control/mcp-sign-in-page-state';
import { useMcpSavedAdd } from './use-remote-control-mcp-account-actions';
import { useMcpNeedsYouHost } from './use-mcp-needs-you-host';
import {
  useCloudMcpCatalog,
  type CloudMcpCatalog,
} from './use-cloud-mcp-catalog';
import {
  opensMcpConnectionPanel,
  RemoteControlMcpConnectionPanel,
  resolveRemoteControlMcpPanelServer,
  connectionTargetOf,
} from './remote-control-mcp-connection-panel';
import {
  MarketplaceHeader,
  MarketplaceUiProvider,
  useMarketplaceUi,
  useMarketplaceUiState,
  type MarketplaceUi,
} from './marketplace-ui';
import { useMarketplaceWorkspaces } from './mcp-workspace-default';
import { RemoteControlLoadingSpinner } from '@/components/remote-control/remote-control-hydration-loading';
import {
  RemoteControlPluginsConnectBanner,
  RemoteControlPluginsConnectPrompt,
} from './remote-control-plugins-connect-prompt';
import { BrandLogo } from '@/components/canopy-logo';
import { useBrand } from '@/components/brand-provider';
import { customizeHeaderTabs } from './customize-header-tabs';
import { useCustomizeAlsoShowLanding } from './customize-also-show-landing';
import type { MarketplaceCatalogView } from '@/lib/marketplace/catalog-contract';
import { marketplacePagerPath } from '@/lib/marketplace/marketplace-params';
import { marketplaceTabListsAccountMcp } from './marketplace-tabs';
import type { CuratedPluginEntry } from '@canopy/protocol/plugin-catalog';
import type { SystemMarketplaceCatalog } from '@/lib/plugin-marketplaces/marketplace-catalog';
import { isCatalogPluginLogoUrl } from '@/lib/marketplace/catalog-plugin-detail-model';
import {
  catalogMarketplaceInputs,
  catalogPublicEntries,
  mergeCatalogMarketplaces,
  pluginListingNames,
  marketplaceMcpRows,
  mergeCuratedPlugins,
  remoteControlMarketplaceInput,
} from './marketplace-catalog-entries';
import { useRemoteControlUnshareState } from './remote-control-shared-unshare-state';
import { isMarketplaceUnshareKind } from '@canopy/ui-shared/lib/marketplace-unshare';
import { WORKFLOW_TYPE_TAB_LABELS } from '@canopy/ui-shared/lib/workflow-labels';
import { publicShareEntry } from './public-share-entries';
import Link from 'next/link';
import {
  selectSyncedPipelines,
  syncedInventoryPause,
  type SyncedDesktopInventory,
} from '@/lib/desktop-inventory/synced-inventory-client';
import {
  useSyncedDesktopInventory,
  useSyncedDesktopInventoryInRegion,
  type CurrentInventoryRelayMatch,
  type SyncedDesktopInventoryValue,
} from './use-synced-desktop-inventory';
import { isSafeExternalImageUrl } from './safe-image-url';
import { useRemoteControlMarketplaceAutomations } from './use-remote-control-marketplace-automations';
import {
  CURATED_PIPELINE_SIGN_IN_PROMPT,
  useRemoteControlCuratedPipelineList,
  type RemoteControlCuratedPipelineList,
} from './use-remote-control-curated-pipeline-list';
import { syncedCustomizeInventoryState } from './customize-inventory-state';

// Templates belong to the Pipelines view; other Marketplace tabs must not
// load their catalog, preview and import controls on first load.
const RemoteControlCuratedPipelines = dynamic(
  () =>
    import('./RemoteControlCuratedPipelines').then(
      (module) => module.RemoteControlCuratedPipelines,
    ),
  {
    // The templates component itself has not loaded yet, so there is nothing
    // to measure: a spinner, not a skeleton.
    loading: () => (
      <DelayedLoadingPlaceholder slowNote="Still loading workflow templates…">
        <CenteredLoadingSpinner spacing="section" />
      </DelayedLoadingPlaceholder>
    ),
  },
);

// A template opened from Browse loads its preview and import on demand, like
// the Pipelines view's templates.
const RemoteControlCuratedPipelinePreview = dynamic(() =>
  import('./RemoteControlCuratedPipelines').then(
    (module) => module.RemoteControlCuratedPipelinePreview,
  ),
);

// Owner-only confirmation code is unnecessary for initial Browse rendering.
const RemoteControlSharedResourceUnshareRow = lazy(() =>
  import('./remote-control-shared-unshare-action').then((module) => ({
    default: module.RemoteControlSharedResourceUnshareRow,
  })),
);

/** Keep the interactive row outside the owner-only action's loading boundary. */
function RemoteControlUnshareRow({
  resource,
  renderRow,
}: {
  resource: RemoteControlSharedResourceUnshare;
  renderRow: (item: CustomizeRowMenuItem) => ReactNode;
}): JSX.Element {
  const [action, setAction] = useState<Pick<
    CustomizeRowMenuItem,
    'onSelect' | 'disabled'
  > | null>(null);
  return (
    <>
      {renderRow({
        id: 'unshare',
        label: 'Unshare…',
        destructive: true,
        onSelect: action?.onSelect ?? (() => {}),
        disabled: action === null || action.disabled,
      })}
      <Suspense fallback={null}>
        <RemoteControlSharedResourceUnshareRow
          resource={resource}
          onAction={setAction}
        />
      </Suspense>
    </>
  );
}

// Opened by the visitor, never part of the first screen: loaded on demand so
// the custom-server UI stays off the Marketplace's first-load JavaScript
// (CAN-3751).
const RemoteControlAddCustomMcpDialog = dynamic(
  () =>
    import('./remote-control-add-custom-mcp-dialog').then(
      (module) => module.RemoteControlAddCustomMcpDialog,
    ),
  { ssr: false },
);
const RemoteControlMcpConnectionEditDialog = dynamic(
  () =>
    import('./remote-control-mcp-connection-edit-dialog').then(
      (module) => module.RemoteControlMcpConnectionEditDialog,
    ),
  { ssr: false },
);
const RemoteControlProviderConnectorPanel = dynamic(
  () =>
    import('./remote-control-provider-connector-panel').then(
      (module) => module.RemoteControlProviderConnectorPanel,
    ),
  { ssr: false },
);
import { useProviderConnectorSelection } from './provider-connector-selection';
import {
  useRemoteControlMarketplaceShares,
  type RemoteControlSharedPaging,
} from './use-remote-control-marketplace-shares';
import {
  collectionDetailPath,
  curatedAutomationDetailPath,
  mcpServerDetailPath,
  pipelineDetailPath,
  pluginDetailPath,
  sharedAgentDetailPath,
  sharedAutomationDetailPath,
  sharedBlueprintDetailPath,
  sharedCollectionDetailPath,
  sharedPipelineDetailPath,
  sharedPluginDetailPath,
  sharedSkillDetailPath,
  skillDetailPath,
} from './plugin-browse-paths';
import { remoteControlMarketplaceDetailPath } from './marketplace-detail-breadcrumbs';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import { useMarketplaceSourcesAccess } from '@canopy/ui-app/marketplace-sources';
import { installWebCustomizeTelemetry } from '@/lib/customize-telemetry';
import { useWebMcpSignInPlacementDriver } from './use-mcp-sign-in-placement';

// Customize analytics (CAN-6806); no visible effect.
installWebCustomizeTelemetry();

export type RemoteControlPluginsFilter = MarketplaceTypeTabId;

/**
 * Cached statuses the desktop projected onto its rows, keyed by row id. Older
 * desktops omit them, and those rows read Not checked.
 */
export function remoteControlMcpStatuses(
  rows: readonly RemoteControlMcpServerRow[],
): UnifiedMcpStatusInput[] {
  return rows.flatMap((row) =>
    row.status ? [{ serverId: row.id, ...row.status }] : [],
  );
}

/**
 * Owned pipelines never include catalog templates, which have their own
 * section below the list, so the home's Source filter omits Curated.
 */
const OWNED_PIPELINE_FILTER_SOURCES = PIPELINE_FILTER_SOURCES.filter(
  (source) => source !== 'curated',
);
/**
 * The Pipelines home lists the account's own pipelines: the paired desktop's
 * pipelines and shares, plus public pipelines the account saved. Unsaved
 * public discovery entries stay in Marketplace.
 */
function isOwnedPipelineEntry(entry: UnifiedPluginEntry): boolean {
  return (
    entry.ref.type === 'pipeline' ||
    (entry.ref.type === 'public-share' && entry.state === 'installed')
  );
}
/**
 * Searches entries by the typed query, except rows the server already matched
 * against this exact query: its matching and the local ranking normalize text
 * differently, and a second pass would drop real matches (a hyphenated name,
 * for one). While the box is ahead of the server, everything is narrowed
 * locally until the answer arrives.
 */
function searchKeepingServerMatches(
  entries: UnifiedPluginEntry[],
  query: string,
  serverRowIds: ReadonlySet<string>,
): RankedResults {
  const isServerRow = (entry: UnifiedPluginEntry): boolean =>
    serverRowIds.has(entry.id);
  return mergeRankedResults(
    // An empty query bands the rows without narrowing them.
    searchUnifiedEntries(entries.filter(isServerRow), '', null),
    searchUnifiedEntries(
      entries.filter((entry) => !isServerRow(entry)),
      query,
      null,
    ),
  );
}

export function WebMcpServerLogo(
  props: ComponentProps<typeof McpServerLogo>,
): JSX.Element {
  return (
    <McpServerLogo
      {...props}
      useRemoteLogo={(url) =>
        url !== undefined &&
        (isSafeExternalImageUrl(url) || isCatalogPluginLogoUrl(url))
          ? url
          : undefined
      }
      renderBrandMark={(size) => <BrandLogo size={size} aria-hidden />}
    />
  );
}

/** Where a pipeline came from; desktops that predate `origin` only sent project pipelines. */
function remoteControlPipelineOrigin(
  pipeline: RemoteControlPipelineSummary,
): RemoteControlPipelineOrigin {
  return pipeline.origin ?? 'project';
}

/** Where the paired desktop runs a pipeline row's Run (CAN-4845). */
interface PipelineRunTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly pipelineId: string;
}

/**
 * Run targets keyed by the row's entry id. A pipeline whose summary names no
 * worktree has none: the desktop needs one to scope the run.
 */
function pipelineRunTargets(
  pipelines: readonly RemoteControlPipelineSummary[],
): Map<string, PipelineRunTarget> {
  const targets = new Map<string, PipelineRunTarget>();
  for (const pipeline of pipelines) {
    const key = `pipeline:${remoteControlPipelineOrigin(pipeline)}:${pipeline.pipelineId}`;
    // First seen wins, agreeing with the rendered row (see the share targets).
    if (targets.has(key)) continue;
    if (!pipeline.workspaceLocalId || !pipeline.worktreeLocalId) continue;
    targets.set(key, {
      workspaceLocalId: pipeline.workspaceLocalId,
      worktreeLocalId: pipeline.worktreeLocalId,
      pipelineId: pipeline.pipelineId,
    });
  }
  return targets;
}

/** Run-unavailable reasons for every pipeline row the Portal renders. */
export function pipelineRunUnavailableForRenderedEntries(
  pipelines: readonly RemoteControlPipelineSummary[],
  sharedPipelines: readonly PipelineApiItem[],
  runTargets: ReadonlyMap<string, PipelineRunTarget>,
): ReadonlyMap<string, string> {
  const reasons = new Map<string, string>();
  const entryIds = [
    ...pipelines.map(
      (pipeline) =>
        `pipeline:${remoteControlPipelineOrigin(pipeline)}:${pipeline.pipelineId}`,
    ),
    ...sharedPipelines.map((pipeline) => `pipeline:shared:${pipeline.id}`),
  ];
  for (const entryId of entryIds) {
    if (!runTargets.has(entryId)) {
      reasons.set(entryId, WORKFLOW_RUN_UNAVAILABLE_HERE);
    }
  }
  for (const pipeline of pipelines) {
    if (pipeline.hasRequiredInputs === true) {
      reasons.set(
        `pipeline:${remoteControlPipelineOrigin(pipeline)}:${pipeline.pipelineId}`,
        'Needs inputs. Start it from the desktop app.',
      );
    }
  }
  return reasons;
}

export function entryPath(
  entry: UnifiedPluginEntry,
  mcpRows: readonly RemoteControlMcpServerRow[],
): string | null {
  switch (entry.ref.type) {
    case 'public-share':
      return entry.ref.sharePath;
    case 'curated-plugin':
      return pluginDetailPath(CURATED_PLUGIN_MARKETPLACE_ID, entry.ref.key);
    case 'marketplace-plugin':
      return pluginDetailPath(entry.ref.marketplaceId, entry.ref.pluginName);
    // A bundled skill has no detail of its own; it opens its plugin (CAN-4844).
    case 'plugin-skill':
      return pluginDetailPath(entry.ref.marketplaceId, entry.ref.pluginName);
    case 'skill':
      return skillDetailPath(entry.ref.sourceId, entry.ref.skillName);
    case 'local-mcp':
      // Account connections live in the cloud; the desktop relay behind the
      // detail route cannot serve them.
      return findAccountMcpRow(mcpRows, entry.ref.serverId, entry.ref.configId)
        ? null
        : mcpServerDetailPath(entry.ref.serverId);
    case 'local-collection':
      return collectionDetailPath(entry.ref.collectionId);
    case 'pipeline':
      // A shared pipeline is a cloud row: its detail is read with the member's
      // own access, not relayed from the paired desktop.
      return entry.ref.source === 'shared'
        ? sharedPipelineDetailPath(entry.ref.remoteId ?? entry.ref.pipelineId)
        : pipelineDetailPath(entry.ref.pipelineId);
    case 'shared-skill':
      return sharedSkillDetailPath(entry.ref.skillId);
    case 'shared-collection':
      return sharedCollectionDetailPath(entry.ref.collectionId);
    case 'shared-agent':
      return sharedAgentDetailPath(entry.ref.agentId);
    // Local agents are desktop-only (CAN-4266): the Portal has no transport
    // for them, so it never lists one and has no route to open.
    case 'local-agent':
      return null;
    case 'shared-plugin':
      return sharedPluginDetailPath(entry.ref.pluginId);
    case 'shared-blueprint':
      return sharedBlueprintDetailPath(entry.ref.blueprintId);
    case 'shared-automation':
      return sharedAutomationDetailPath(entry.ref.automationId);
    case 'curated-automation':
      return curatedAutomationDetailPath(entry.ref.key);
    default:
      return null;
  }
}

/**
 * The connector a provider connector row opens in its panel (CAN-7857). It
 * has no route: the connector lives in the provider account, and only the
 * paired desktop's synced reads describe it.
 */
function providerConnectorPanelName(entry: UnifiedPluginEntry): string | null {
  return entry.ref.type === 'provider-connector' ? entry.ref.displayName : null;
}

/** The paired desktop's rows behind the Marketplace, live or synced. */
interface DesktopRows {
  marketplaces: RemoteControlMarketplaceRow[];
  skills: RemoteControlSkillRow[];
  mcpServers: RemoteControlMcpServerRow[];
  providerConnectors: ProviderConnectorInput[];
  collections: RemoteControlCollectionRow[];
  pipelines: RemoteControlPipelineSummary[];
}

interface DesktopLoadState {
  phase: 'loading' | 'ready' | 'error';
  rows: DesktopRows;
  truncated: boolean;
}

interface MarketplaceLoadState {
  /** Desktop rows, or the cloud read while no desktop contributes any. */
  phase: 'loading' | 'ready' | 'error';
  /** `null` while the account MCP rows are off for this user. */
  cloudPhase: CloudMcpCatalog['phase'] | null;
  entries: UnifiedPluginEntry[];
  /** Independent entries for action resolution when the cached rows aren't proven. */
  cloudEntries: UnifiedPluginEntry[] | null;
  truncated: boolean;
}

export const NO_DESKTOP_ROWS: DesktopRows = {
  marketplaces: [],
  skills: [],
  mcpServers: [],
  providerConnectors: [],
  collections: [],
  pipelines: [],
};
/**
 * One key for every mode the page renders the marketplace in (cloud only or
 * synced inventory). A key per mode remounted it as the page resolved,
 * dropping the search text typed meanwhile.
 */
const MARKETPLACE_KEY = 'marketplace';

const CLOUD_ONLY: DesktopLoadState = {
  phase: 'ready',
  rows: NO_DESKTOP_ROWS,
  truncated: false,
};
const NO_CURATED_MCP: CuratedMcpServerEntry[] = [];
const NO_PUBLIC_ENTRIES: UnifiedPluginEntry[] = [];
const NO_CLOUD_MARKETPLACES: SystemMarketplaceCatalog[] = [];
const NO_CLOUD_CURATED_PLUGINS: CuratedPluginEntry[] = [];
const NO_CURATED_AUTOMATIONS: CuratedAutomationSummary[] = [];
const NO_CURATED_PIPELINE_PAGE: CuratedPipelineListResponse = {
  version: 1,
  data: [],
  nextCursor: null,
};

/** Two banded result sets as one, `first`'s rows leading each band. */
function mergeRankedResults(
  first: RankedResults,
  second: RankedResults,
): RankedResults {
  return {
    installed: [...first.installed, ...second.installed],
    curatedPlugins: [...first.curatedPlugins, ...second.curatedPlugins],
    curatedApps: [...first.curatedApps, ...second.curatedApps],
    marketplace: [...first.marketplace, ...second.marketplace],
    sharedPlugins: [...first.sharedPlugins, ...second.sharedPlugins],
    skills: [...first.skills, ...second.skills],
    pipelines: [...first.pipelines, ...second.pipelines],
    automations: [...first.automations, ...second.automations],
    collections: [...first.collections, ...second.collections],
    agents: [...first.agents, ...second.agents],
    projectTemplates: [...first.projectTemplates, ...second.projectTemplates],
  };
}

/** A public card is a real link, so it opens in a new tab and is crawlable. */
function publicEntryHref(entry: UnifiedPluginEntry): string | undefined {
  return entry.ref.type === 'public-share'
    ? remoteControlMarketplaceDetailPath(entry.ref.sharePath)
    : undefined;
}

/** Freshness + refresh affordance the synced-inventory mode renders. */
export interface MarketplaceSyncControls {
  refresh: () => void;
  refreshing: boolean;
  /** The last refresh failed; the entries shown are the previous ones. */
  degraded: boolean;
}

/**
 * A team or organization pipeline from the cloud list, as the row the
 * Marketplace renders: a `shared` pipeline that names who it is shared with.
 */
function sharedPipelineInfo(pipeline: PipelineApiItem): PipelineInfo {
  return {
    id: pipeline.id,
    name: pipeline.name,
    description: pipeline.description,
    icon: pipeline.icon,
    filename: '',
    createdAt: pipeline.createdAt,
    updatedAt: pipeline.updatedAt,
    triggerTypes: pipeline.triggerTypes,
    scopes: pipeline.scopes ?? ['directory'],
    source: 'shared',
    readonly: true,
    remoteId: pipeline.id,
    shareScope: pipeline.shareScope,
    owner: pipeline.owner,
    createdBy: pipeline.createdBy,
  };
}

/**
 * One "Show more pipelines" control for every pipeline catalog with a next
 * page, as the desktop's Workflows tab offers one for shared and curated.
 */
function withCuratedPipelinePaging(
  shared: RemoteControlSharedPaging | null | undefined,
  curated: RemoteControlCuratedPipelineList,
): RemoteControlSharedPaging | null | undefined {
  if (curated.nextCursor === null || curated.error) return shared;
  return {
    hasMore: true,
    loadingMore: (shared?.loadingMore ?? false) || curated.loading,
    loadMore: () => {
      curated.onLoadMore();
      if (shared?.hasMore) shared.loadMore();
    },
  };
}

export function buildMarketplaceEntries(input: {
  viewerId?: string | null;
  viewerContextKey?: string | null;
  personalOrganizationId: string | null;
  marketplaces: RemoteControlMarketplaceRow[];
  skills: RemoteControlSkillRow[];
  mcpServers: RemoteControlMcpServerRow[];
  providerConnectors: ProviderConnectorInput[];
  curatedMcpServers: CuratedMcpServerEntry[];
  accountConnections: AccountMcpConnection[] | null;
  customizeAllSearch?: boolean;
  sessionOverlay?: MarketplaceSessionOverlay;
  collections: RemoteControlCollectionRow[];
  pipelines: RemoteControlPipelineSummary[];
  /** Read from the cloud, so they list with or without a paired desktop. */
  sharedAutomations: SharedAutomationSummary[];
  curatedAutomations: CuratedAutomationSummary[];
  /** The cloud's curated pipeline templates, listed as on desktop. */
  curatedPipelines: CuratedPipelineSummary[];
  /** Team and organization shares of the other reusable types, also cloud. */
  sharedSkills: SharedSkillSummary[];
  sharedPipelines: PipelineApiItem[];
  sharedCollections: SharedCollectionSummary[];
  sharedAgents: SharedAgentSummary[];
  sharedPlugins: SharedPluginSummary[];
  sharedProjectTemplates: WorkspaceTemplateShareSummary[];
  /** The cloud's public catalogs; empty when the server supplied none. */
  cloudMarketplaces: readonly SystemMarketplaceCatalog[];
  cloudCuratedPlugins: readonly CuratedPluginEntry[];
  /** The listing each installed plugin was added from (`pluginListingNames`). */
  pluginListingNames?: ReadonlyMap<string, string>;
  appName: string;
  pipelineRunUnavailable: ReadonlyMap<string, string>;
}): UnifiedPluginEntry[] {
  const marketplaces = mergeCatalogMarketplaces(
    input.marketplaces.map(remoteControlMarketplaceInput),
    catalogMarketplaceInputs(input.cloudMarketplaces),
    input.pluginListingNames,
  );
  return buildUnifiedPluginEntries({
    viewerId: input.viewerId,
    retainProviderListings: true,
    personalOrganizationId: input.personalOrganizationId,
    // Merged per plugin, not per marketplace: the desktop row owns what it
    // reports, and the rest of a partially synced marketplace stays listed.
    marketplaces,
    curatedPlugins: mergeCuratedPlugins(
      curatedCatalogFromMarketplaces(marketplaces),
      input.cloudCuratedPlugins,
    ),
    installedSkills: input.skills,
    mcpServers: marketplaceMcpRows(input.mcpServers, input.accountConnections),
    mcpStatuses: remoteControlMcpStatuses(input.mcpServers),
    curatedMcpServers: input.curatedMcpServers,
    // The MCP panel this page opens for an integration card cannot install a
    // plugin, so a single-key curated plugin keeps its own card and detail
    // route here (REG-3033). The synced marketplace rows carry no plugin
    // details either, so the fold would have nothing to read.
    foldSingleKeyPlugins: false,
    customizeAllSearch: input.customizeAllSearch,
    curatedPluginSessionInstalls:
      input.customizeAllSearch && input.sessionOverlay
        ? marketplacePluginSessionInstalls(
            input.sessionOverlay,
            CURATED_PLUGIN_MARKETPLACE_ID,
          )
        : undefined,
    providerConnectors: input.providerConnectors,
    pipelineRunUnavailable: input.pipelineRunUnavailable,
    ownedPipelineIds: automationOwnedPipelineIds(input.pipelines),
    pipelines: [
      ...input.pipelines.map((pipeline): UnifiedPipelineInput => {
        // The list parser checks no optional fields, so the audience is
        // narrowed like the plan picker's, dropping an unknown value.
        const { shareScope } = projectRemoteControlPipelineMetadata({
          shareScope: pipeline.shareScope,
        });
        return {
          id: pipeline.pipelineId,
          name: pipeline.name,
          description: pipeline.description ?? '',
          icon: '',
          filename: pipeline.source ?? '',
          createdAt: '',
          updatedAt: '',
          triggerTypes: pipeline.triggerTypes ?? [],
          ...(pipeline.stepCount === undefined
            ? {}
            : { stepCount: pipeline.stepCount }),
          scopes: pipeline.scopes ?? ['directory'],
          source: remoteControlPipelineOrigin(pipeline),
          readonly: true,
          // The author-side link folds the viewer's own share into this row.
          ...(pipeline.shareRemoteId
            ? { shareRemoteId: pipeline.shareRemoteId }
            : {}),
          ...(pipeline.shareRemoteId && shareScope ? { shareScope } : {}),
        };
      }),
      ...input.sharedPipelines.map(sharedPipelineInfo),
    ],
    localCollections: input.collections,
    // The desktop's own automations are not synced to the portal, so only the
    // cloud's team-shared and curated ones list here.
    sharedAutomations: input.sharedAutomations,
    curatedAutomations: input.curatedAutomations,
    curatedPipelines: input.curatedPipelines,
    sharedSkills: input.sharedSkills,
    sharedCollections: input.sharedCollections,
    sharedAgents: input.sharedAgents,
    sharedPlugins: input.sharedPlugins,
    sharedBlueprints: input.sharedProjectTemplates,
    appName: input.appName,
  });
}

/**
 * Why no row's installed status can change here: no desktop is paired with
 * this browser since Portal retired (CAN-5986).
 */
const NO_DESKTOP_STATUS_REASON = 'Connect your desktop to manage status.';

/** No paired desktop serves MCP management here. */
const NO_DESKTOP_MCP_GATE: RemoteControlMcpManagementGate = {
  commandsDisabled: true,
  mutationsAvailable: false,
  managementAvailable: false,
};

/** A kind whose rows come, in whole or in part, from a cloud list. */
type CloudListKind = Exclude<MarketplaceKindFilter, 'app'>;

/**
 * How each cloud list is named in the "couldn't load" notice and on its
 * Show more button, in type-tab order.
 */
const CLOUD_LIST_LABELS: readonly (readonly [CloudListKind, string])[] = [
  ['plugin', 'plugins'],
  ['skill', 'skills'],
  ['pipeline', WORKFLOW_TYPE_TAB_LABELS.pipeline.toLowerCase()],
  ['automation', WORKFLOW_TYPE_TAB_LABELS.automation.toLowerCase()],
  ['collection', 'collections'],
  ['agent', 'agents'],
  ['blueprint', WORKSPACE_TEMPLATE_SHARE_LABEL_PLURAL_LOWER],
];

const CLOUD_LIST_FORMAT = new Intl.ListFormat('en', {
  style: 'long',
  type: 'conjunction',
});

/** `skills`, `skills and workflows`, `skills, workflows, and agents`. */
function cloudListNames(kinds: ReadonlySet<CloudListKind>): string | null {
  const names = CLOUD_LIST_LABELS.filter(([kind]) => kinds.has(kind)).map(
    ([, label]) => label,
  );
  return names.length > 0 ? CLOUD_LIST_FORMAT.format(names) : null;
}

/**
 * Rows from the synced inventory (CAN-2830). A kind with no valid synced
 * document simply contributes nothing; the page never blocks on one kind.
 */
function syncedDesktopState(
  inventory: SyncedDesktopInventory,
): DesktopLoadState {
  // No paired desktop scopes the pipelines to one of its workspaces.
  const pipelines = selectSyncedPipelines(inventory, null);
  return {
    phase: 'ready',
    rows: {
      marketplaces: inventory.marketplaces?.marketplaces ?? [],
      skills: inventory.skills?.skills ?? [],
      mcpServers: inventory.mcpServers?.servers ?? [],
      providerConnectors: inventory.mcpServers?.providerConnectors ?? [],
      collections: inventory.collections?.collections ?? [],
      // The SAME projection the list renders. Flattening every worktree's
      // rows and keying by pipeline id alone let a duplicate id from another
      // worktree overwrite the displayed row's share target, so Share could
      // publish a different branch's YAML (review on #3166).
      pipelines: pipelines.pipelines,
    },
    truncated:
      inventory.truncated ||
      inventory.marketplaces?.truncated === true ||
      inventory.skills?.truncated === true ||
      inventory.mcpServers?.truncated === true ||
      inventory.collections?.truncated === true ||
      pipelines.truncated,
  };
}

export function UnifiedMarketplace({
  viewerId = null,
  viewerContextKey = null,
  catalog = null,
  initialFilter,
  onFilterChange,
  inventory = null,
  inventoryRelayMatch = null,
  syncControls,
  guest = false,
  cloudMcp = null,
  sharedAgentsEnabled = false,
  notice,
  chrome = 'inline',
  pipelinesHome = false,
  installedInventory,
  retryInventory,
}: {
  viewerId?: string | null;
  viewerContextKey?: string | null;
  /**
   * The server-loaded public catalog (CAN-2989). Its lanes are seeds: a guest
   * renders from them alone and never refetches one, even an empty one. Its
   * presence also makes the tabs and search URL-backed, since the server pages
   * and searches the public directory per kind.
   */
  catalog?: MarketplaceCatalogView | null;
  initialFilter: RemoteControlPluginsFilter;
  onFilterChange?: (filter: RemoteControlPluginsFilter) => void;
  /** Synced-inventory mode when set; omitted ⇒ cloud-only mode. */
  inventory?: SyncedDesktopInventory | null;
  inventoryRelayMatch?: CurrentInventoryRelayMatch | null;
  syncControls?: MarketplaceSyncControls;
  /** Guests cannot share to Cloud. */
  guest?: boolean;
  /** The curated catalog and account connections; null when not served. */
  cloudMcp?: CloudMcpCatalog | null;
  /** Shared custom agents, resolved on the server for the principal. */
  sharedAgentsEnabled?: boolean;
  /** Page state that no longer blocks the list, shown above it. */
  notice?: ReactNode;
  /**
   * `outside`: the page renders the title, search and tabs above the data
   * region this marketplace renders in (CAN-3751), with the state they share
   * lifted to the page; this renders only what its data fills in.
   */
  chrome?: 'inline' | 'outside';
  pipelinesHome?: boolean;
  installedInventory?: CustomizeInventoryState;
  retryInventory?: () => void;
}): JSX.Element {
  const router = useRouter();
  const brand = useBrand();
  const {
    enabled: contextEnabled,
    loaded: contextLoaded,
    workspaceContext,
    personalOrganizationId,
    accountId: navigationAccountId,
  } = useWorkspaceContextOrganizations();
  const scopingContext =
    contextEnabled && contextLoaded ? workspaceContext : undefined;
  const ui = useMarketplaceUi(initialFilter, catalog, pipelinesHome);
  const {
    filter,
    query,
    pipelineFilterValues,
    setPipelineFilterValues,
    browseSectionId,
    setBrowseSectionId,
    categoryQuery,
    setCategoryQuery,
    addCustomMcpOpen,
    setAddCustomMcpOpen,
    setAgentsUnavailable,
  } = ui;
  const deferredQuery = useDeferredValue(query);
  const deferredCategoryQuery = useDeferredValue(categoryQuery);
  const [mcpPanelEntry, setMcpPanelEntry] = useState<
    | (Pick<UnifiedPluginEntry, 'id' | 'ref' | 'name'> & { serverKey?: string })
    | null
  >(null);
  const detailSelectionGeneration = useRef(0);
  const selectMcpPanelEntry = useCallback(
    (entry: typeof mcpPanelEntry): void => {
      detailSelectionGeneration.current += 1;
      setMcpPanelEntry(entry);
    },
    [],
  );
  const navigationParams = useSearchParams();
  const navigationQuery = navigationParams?.toString() ?? '';
  const [navigationHydrated, setNavigationHydrated] = useState(false);
  useEffect(() => {
    // The organization provider restores the tab's selection after hydration.
    // Claim the request only after that initial effect pass and membership load.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNavigationHydrated(true);
  }, []);
  const navigationReady =
    navigationHydrated && (!contextEnabled || contextLoaded);
  const navigationScope = JSON.stringify([
    navigationAccountId,
    scopingContext ?? null,
  ]);
  const targetRequest = parseAccountMcpNavigation(
    new URLSearchParams(navigationQuery),
  );
  const targetQueryKey = JSON.stringify(targetRequest);
  const requestKey = `${navigationScope}/${targetQueryKey}`;
  useLayoutEffect(() => {
    detailSelectionGeneration.current += 1;
  }, [requestKey]);
  const [mcpNavigationState, setMcpNavigationState] = useState<{
    scope: string | null;
    target: string;
    consumed: boolean;
    invalidated: boolean;
  }>({
    scope: null,
    target: targetQueryKey,
    consumed: false,
    invalidated: false,
  });
  if (navigationReady && mcpNavigationState.scope !== navigationScope) {
    const initialScope = mcpNavigationState.scope === null;
    setMcpNavigationState({
      scope: navigationScope,
      target: targetQueryKey,
      consumed: !initialScope,
      invalidated: !initialScope,
    });
    setMcpPanelEntry(null);
  } else if (mcpNavigationState.target !== targetQueryKey) {
    setMcpNavigationState({
      scope: navigationScope,
      target: targetQueryKey,
      consumed: false,
      invalidated: false,
    });
  }
  const navigationIsCurrent =
    navigationReady &&
    mcpNavigationState.scope === navigationScope &&
    mcpNavigationState.target === targetQueryKey &&
    !mcpNavigationState.invalidated;
  const closeMcpNavigation = (): void => {
    setMcpNavigationState({ ...mcpNavigationState, consumed: true });
    const params = new URLSearchParams(navigationQuery);
    params.delete('mcpServer');
    params.delete('mcpConfig');
    router.replace(
      `/portal/plugins/marketplace${params.size ? `?${params.toString()}` : ''}`,
      { scroll: false },
    );
  };
  const mcpWorkspaces = useMarketplaceWorkspaces(cloudMcp?.canConnect === true);
  const categorySearchRef = useRef<HTMLInputElement>(null);
  const cloudOnly = !inventory;
  const syncedDesktop = useMemo(
    (): DesktopLoadState =>
      inventory ? syncedDesktopState(inventory) : CLOUD_ONLY,
    [inventory],
  );
  // The selected computer's live changes (CAN-7442) and the ones it confirmed
  // this session, which the synced rows show only after the next sync.
  const computer = useMarketplaceComputer();
  const matchedInstallId = marketplaceActionInstallId(
    computer,
    inventory?.device?.clientDeviceId,
    inventoryRelayMatch,
  );
  // Display may retain receipts on the exact verified response during a
  // refresh. Neither a replacement response nor a new leg inherits that
  // association. A submitted removal can outlast a gap in proof, but not
  // a tombstone or a replacement naming a different install.
  const [verifiedDisplay, setVerifiedDisplay] = useState<{
    inventory: SyncedDesktopInventory | null;
    installId: string;
    leg: typeof computer.recordRemovalReceipt;
  } | null>(null);
  const verifiedForLeg =
    verifiedDisplay !== null &&
    verifiedDisplay.leg === computer.recordRemovalReceipt &&
    computer.connection === 'live' &&
    inventory?.device?.clientDeviceId === verifiedDisplay.installId
      ? verifiedDisplay
      : null;
  const retainedDisplay =
    inventory !== null && verifiedForLeg?.inventory === inventory;
  const removalInstallId =
    matchedInstallId ?? verifiedForLeg?.installId ?? null;
  if (
    inventory !== null &&
    matchedInstallId !== null &&
    (!retainedDisplay || verifiedForLeg?.installId !== matchedInstallId)
  ) {
    setVerifiedDisplay({
      inventory,
      installId: matchedInstallId,
      leg: computer.recordRemovalReceipt,
    });
  } else if (verifiedDisplay !== null && verifiedForLeg === null) {
    setVerifiedDisplay(null);
  } else if (!retainedDisplay && verifiedForLeg?.inventory) {
    setVerifiedDisplay({ ...verifiedForLeg, inventory: null });
  }
  const overlayStore = useMarketplaceOverlay();
  const sessionOverlay = overlayStore.overlayFor(computer.deviceId);
  const desktop = useMemo((): DesktopLoadState => {
    if (matchedInstallId === null && !retainedDisplay) return syncedDesktop;
    const rows = applyMarketplaceOverlay(syncedDesktop.rows, sessionOverlay);
    return rows === syncedDesktop.rows
      ? syncedDesktop
      : { ...syncedDesktop, rows };
  }, [syncedDesktop, sessionOverlay, matchedInstallId, retainedDisplay]);
  const { pipelines: pipelineRows } = desktop.rows;
  const runTargets = useMemo(
    () => pipelineRunTargets(pipelineRows),
    [pipelineRows],
  );
  const automations = useRemoteControlMarketplaceAutomations({
    enabled: !guest,
    query: deferredQuery,
  });
  // A public card whose share the viewer unshared stays gone when a
  // retained catalog comes back through history (CAN-4263).
  const removedShares = useRemoteControlUnshareState();
  const publicEntries = useMemo(
    () =>
      catalog
        ? catalogPublicEntries(catalog).filter(
            (entry) =>
              entry.ref.type !== 'public-share' ||
              !isMarketplaceUnshareKind(entry.ref.shareKind) ||
              !removedShares.hasPublic(
                entry.ref.shareKind,
                entry.ref.externalId,
              ),
          )
        : NO_PUBLIC_ENTRIES,
    [catalog, removedShares],
  );
  // A guest's curated automations are the server seed; an account keeps its
  // own paged read, which already includes them.
  const curatedAutomations =
    guest && catalog
      ? catalog.curatedAutomations.data
      : guest
        ? NO_CURATED_AUTOMATIONS
        : automations.curated;
  const shares = useRemoteControlMarketplaceShares({
    enabled: !guest,
    agentsEnabled: sharedAgentsEnabled,
    query: deferredQuery,
  });
  const pipelineRunUnavailable = useMemo(
    () =>
      pipelineRunUnavailableForRenderedEntries(
        pipelineRows,
        shares.pipelines,
        runTargets,
      ),
    [pipelineRows, runTargets, shares.pipelines],
  );
  // Availability is global and independent of the current kind/search page.
  const tabs = useMemo(
    () =>
      marketplaceTypeTabs({
        agents:
          (catalog?.publicAgentsAvailable ?? false) || shares.agentsAvailable,
        projectTemplates:
          (catalog?.publicProjectTemplatesAvailable ?? false) || !guest,
      }),
    [
      catalog?.publicAgentsAvailable,
      catalog?.publicProjectTemplatesAvailable,
      guest,
      shares.agentsAvailable,
    ],
  );
  // New Customize (CAN-6809) shows its own tabs in the header; `tabs` above
  // stays the lists' availability.
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  // A bookmarked tab the account cannot list falls back to All rather than
  // selecting a tab that is not on screen.
  const activeFilter =
    filter !== 'sources' && tabs.some((tab) => tab.id === filter)
      ? filter
      : 'all';
  const headerTabs = discoveryEnabled
    ? customizeHeaderTabs(
        tabs.some((tab) => tab.id === 'agent'),
        activeFilter,
      )
    : tabs;
  const customizeAllSearch =
    discoveryEnabled && activeFilter === 'all' && deferredQuery.trim() !== '';
  // A pager link keeps the link's own state (`installed`, `section`, …).
  const pagerParams = new URLSearchParams(navigationQuery);
  // New Customize's All leaves workflows to their own view (CAN-7691), so
  // its list neither pages nor retries the curated workflow catalog.
  const workflowsListed = customizeTabListsWorkflows(
    activeFilter,
    discoveryEnabled,
  );
  // Browse lists curated pipeline templates where the desktop's does, on the
  // tab on screen that lists workflows; the Pipelines home keeps its own
  // templates section. All reads them too, even where it doesn't list them,
  // so a search carried into Workflows finds its matches at once. Browse's
  // search reads the catalog on the server. A guest's templates are the
  // server seed.
  const curatedPipelines = useRemoteControlCuratedPipelineList({
    enabled:
      !pipelinesHome && (activeFilter === 'all' || activeFilter === 'workflow'),
    seed: guest
      ? (catalog?.curatedPipelines ?? NO_CURATED_PIPELINE_PAGE)
      : undefined,
    search: deferredQuery,
  });
  const [curatedPreviewKey, setCuratedPreviewKey] = useState<string | null>(
    null,
  );
  // The preview owns the lock against adding a template twice, so it stays
  // mounted once opened: a reopened template that may still be adding stays
  // locked.
  const [curatedPreviewMounted, setCuratedPreviewMounted] = useState(false);
  const cloudMarketplaces =
    catalog?.systemMarketplaces ?? NO_CLOUD_MARKETPLACES;
  const cloudCuratedPlugins =
    catalog?.curatedPlugins ?? NO_CLOUD_CURATED_PLUGINS;
  // The page's tabs, rendered above this, hide Agents once the list says the
  // account cannot read it.
  const agentsUnavailable =
    !guest && sharedAgentsEnabled && !shares.agentsAvailable;
  useEffect(() => {
    setAgentsUnavailable(agentsUnavailable);
  }, [agentsUnavailable, setAgentsUnavailable]);
  const curatedMcpServers = cloudMcp?.curatedServers ?? NO_CURATED_MCP;
  // The catalog serves an empty list while its read is pending or failed. That
  // is not "this account has no connections": it must not drop device rows.
  const accountConnections =
    cloudMcp && (cloudMcp.phase === 'ready' || cloudMcp.connections.length > 0)
      ? cloudMcp.connections
      : null;
  const [mcpAccountEditor, setMcpAccountEditor] = useState<{
    connection: AccountMcpConnection;
    scope: string;
  } | null>(null);
  // A sign-in's "All projects" choice claims once its account connects,
  // whichever connector is open (CAN-8552).
  useWebMcpSignInPlacementDriver(
    cloudMcp && cloudMcp.phase !== 'loading' ? cloudMcp.connections : null,
  );
  const cloudPhase = cloudMcp?.phase ?? null;
  const [cloudFirstReadDone, setCloudFirstReadDone] = useState(false);
  if (cloudPhase !== null && cloudPhase !== 'loading' && !cloudFirstReadDone)
    setCloudFirstReadDone(true);
  const mcpScope = JSON.stringify([
    navigationAccountId,
    viewerId,
    viewerContextKey,
  ]);
  const [scopedStartRequests, setScopedStartRequests] = useState(() => ({
    scope: mcpScope,
    requests: createAccountMcpStartRequests(),
  }));
  if (scopedStartRequests.scope !== mcpScope)
    setScopedStartRequests({
      scope: mcpScope,
      requests: createAccountMcpStartRequests(),
    });
  const mcpStartRequests = discoveryEnabled
    ? scopedStartRequests.requests
    : undefined;
  const mcpEditAccount =
    mcpAccountEditor?.scope === mcpScope ? mcpAccountEditor.connection : null;
  // A provider connector belongs to the desktop whose synced inventory named
  // it; another viewer, computer or synced desktop closes its panel.
  const [connectorPanelName, setConnectorPanelName] =
    useProviderConnectorSelection(
      JSON.stringify([
        mcpScope,
        computer.deviceId,
        inventory?.device?.clientDeviceId ?? null,
      ]),
    );
  const desktopMcpRows = desktop.rows.mcpServers;
  const mcpRows = useMemo(
    () => marketplaceMcpRows(desktopMcpRows, accountConnections),
    [accountConnections, desktopMcpRows],
  );
  // Installed status from the selected computer, live over direct Remote
  // Control (CAN-7442). Read-only, with its reason, while no computer is
  // selected or its connection can't take changes. An uninstall's removed
  // targets are kept for this computer until the synced rows agree.
  const { replace: replaceOverlay } = overlayStore;
  const selectedDeviceId = computer.deviceId;
  const computerEpoch = useMemo(
    () => ({
      generation: computer.generation,
      leg: computer.recordRemovalReceipt,
    }),
    [computer.generation, computer.recordRemovalReceipt],
  );
  const currentComputerEpoch = useRef<typeof computerEpoch | null>(null);
  useLayoutEffect(() => {
    currentComputerEpoch.current = computerEpoch;
    return () => {
      currentComputerEpoch.current = null;
    };
  }, [computerEpoch]);
  const installedStatus = useClientInstalledItemStatuses({
    client: computer.client,
    unsupportedReason: NO_DESKTOP_STATUS_REASON,
    generation: computer.generation,
    onRemoved: computer.recordRemovalReceipt,
    // Status follows this tab's scope, not the paired computer's (CAN-7860).
    // Scoping off sends no scope; a scope still loading defers the read.
    context: contextEnabled
      ? contextLoaded
        ? workspaceContext
        : null
      : undefined,
  });
  const liveSnapshot =
    computer.connection === 'live' && installedStatus.state.kind === 'ready'
      ? installedStatus.state.snapshot
      : null;
  // The status that belongs to the rows shown: live once they are proved to
  // be this computer's, otherwise the one synced with them (CAN-10033).
  const listingNames = useMemo(
    () =>
      pluginListingNames(
        (matchedInstallId !== null ? liveSnapshot : null) ??
          inventory?.installedItems,
      ),
    [matchedInstallId, liveSnapshot, inventory?.installedItems],
  );
  // A request for the computer can still return the account fallback.
  // Reconcile its live receipts with cached rows only when they're proven.
  const overlayRows = matchedInstallId !== null ? syncedDesktop.rows : null;
  const marketplaceListComplete =
    inventory?.marketplaces != null &&
    inventory.marketplaces.truncated !== true;
  useEffect(() => {
    if (
      selectedDeviceId === null ||
      currentComputerEpoch.current !== computerEpoch
    )
      return;
    const next = reconcileMarketplaceOverlay(
      sessionOverlay,
      overlayRows,
      liveSnapshot,
      discoveryEnabled,
      marketplaceListComplete,
    );
    if (next !== sessionOverlay)
      replaceOverlay(selectedDeviceId, next, sessionOverlay);
  }, [
    selectedDeviceId,
    computerEpoch,
    sessionOverlay,
    overlayRows,
    liveSnapshot,
    replaceOverlay,
    discoveryEnabled,
    marketplaceListComplete,
  ]);
  const { phase, entries, cloudEntries, truncated } =
    useMemo((): MarketplaceLoadState => {
      const input = {
        viewerId,
        personalOrganizationId,
        ...desktop.rows,
        mcpServers: desktopMcpRows,
        cloudMarketplaces,
        cloudCuratedPlugins,
        pluginListingNames: listingNames,
        curatedMcpServers,
        accountConnections,
        customizeAllSearch,
        sessionOverlay,
        sharedAutomations: automations.shared,
        curatedAutomations,
        curatedPipelines: curatedPipelines.rows,
        sharedSkills: shares.skills,
        sharedPipelines: shares.pipelines,
        sharedCollections: shares.collections,
        sharedAgents: shares.agents,
        sharedPlugins: shares.plugins,
        sharedProjectTemplates: shares.projectTemplates,
        appName: brand.displayName,
        pipelineRunUnavailable,
      };
      const cloudEntries = marketplaceCloudActionEntries(
        cloudOnly,
        matchedInstallId,
        computer.connection,
        () => buildMarketplaceEntries({ ...input, ...NO_DESKTOP_ROWS }),
      );
      return {
        // With no desktop rows to wait for, the cloud read is the page load.
        phase:
          cloudOnly && cloudPhase === 'loading' ? 'loading' : desktop.phase,
        cloudPhase,
        entries: stripUnprovenStatusAliases(
          [...publicEntries, ...buildMarketplaceEntries(input)],
          cloudEntries,
        ),
        cloudEntries,
        truncated: desktop.truncated,
      };
    }, [
      personalOrganizationId,
      viewerId,
      publicEntries,
      cloudMarketplaces,
      cloudCuratedPlugins,
      listingNames,
      accountConnections,
      customizeAllSearch,
      sessionOverlay,
      curatedAutomations,
      curatedPipelines.rows,
      automations.shared,
      brand.displayName,
      computer.connection,
      cloudOnly,
      cloudPhase,
      curatedMcpServers,
      desktop,
      desktopMcpRows,
      matchedInstallId,
      shares.agents,
      shares.collections,
      shares.pipelines,
      shares.plugins,
      shares.projectTemplates,
      shares.skills,
      pipelineRunUnavailable,
    ]);
  const automationsFailed = automations.failed;
  const failedCloudLists = useMemo((): string | null => {
    const kinds = new Set<CloudListKind>(shares.failedKinds);
    if (automationsFailed) kinds.add('automation');
    return cloudListNames(kinds);
  }, [automationsFailed, shares.failedKinds]);
  const retryAutomations = automations.retry;
  const retryShares = shares.retry;
  const retryCloudLists = useCallback((): void => {
    if (automationsFailed) retryAutomations();
    retryShares();
  }, [automationsFailed, retryAutomations, retryShares]);
  const toasts = useRemoteControlToastStore();
  // Running a workflow needed the paired desktop's Portal session (CAN-4845),
  // which is retired (CAN-5986): Run renders disabled with the shared reason.
  const workflowActions = useMemo(
    (): CustomizeWorkflowActions => ({
      capabilities: WEB_CAPABILITIES,
      onActionError: (message: string): void => {
        toasts.add({ type: 'error', message });
      },
    }),
    [toasts],
  );
  const targetedMcpServer =
    targetRequest.kind === 'target' &&
    cloudMcp?.phase === 'ready' &&
    cloudMcp.canConnect &&
    navigationIsCurrent
      ? resolveAccountMcpNavigation(
          targetRequest,
          cloudMcp.connections,
          cloudMcp.curatedServers,
        )
      : null;
  const targetIsOpen =
    targetRequest.kind !== 'none' &&
    !mcpNavigationState.consumed &&
    navigationIsCurrent;
  const targetNotice = !targetIsOpen
    ? null
    : targetRequest.kind === 'invalid'
      ? 'This MCP settings link is invalid'
      : !cloudMcp?.canConnect
        ? 'MCP settings are unavailable for this account'
        : cloudMcp.phase === 'loading'
          ? 'Loading MCP settings…'
          : cloudMcp.phase === 'error'
            ? 'Couldn’t load login details'
            : !targetedMcpServer
              ? 'This MCP server is no longer available'
              : null;
  const selectedMcpEntry = entries.find(
    (entry) => entry.id === mcpPanelEntry?.id,
  );
  const mcpPanelServer = useMemo(
    () =>
      mcpPanelEntry
        ? resolveRemoteControlMcpPanelServer(
            selectedMcpEntry ?? mcpPanelEntry,
            mcpRows,
            curatedMcpServers,
          )
        : null,
    [curatedMcpServers, selectedMcpEntry, mcpPanelEntry, mcpRows],
  );
  const recoveryServerKey = !cloudMcp?.canConnect
    ? undefined
    : targetIsOpen
      ? targetRequest.kind === 'target' && !targetedMcpServer
        ? targetRequest.serverKey
        : undefined
      : !mcpPanelServer
        ? mcpPanelEntry?.serverKey
        : undefined;
  const {
    recovery: missingPanelRecovery,
    connectionRecovery: missingConnectionRecovery,
  } = useMcpSavedAdd(
    mcpStartRequests,
    recoveryServerKey,
    targetIsOpen && targetRequest.kind === 'target'
      ? targetRequest.configId
      : undefined,
  );

  const pipelineFilters =
    activeFilter === 'workflow'
      ? pipelineFilterValues
      : DEFAULT_PIPELINE_FILTERS;
  const pipelineFiltersActive = hasActivePipelineFilters(pipelineFilterValues);
  const visible = useMemo(
    () => entries.filter((entry) => marketplaceEntryInTab(entry, activeFilter)),
    [entries, activeFilter],
  );
  // Public directory navigation and account cursor lists remain independent.
  const cloudPaging: readonly {
    kind: CloudListKind;
    paging: RemoteControlSharedPaging | null | undefined;
  }[] =
    activeFilter === 'workflow'
      ? [
          {
            kind: 'pipeline',
            paging: withCuratedPipelinePaging(
              shares.paging.pipeline,
              curatedPipelines,
            ),
          },
          { kind: 'automation', paging: automations },
        ]
      : activeFilter === 'all'
        ? workflowsListed
          ? [
              {
                kind: 'pipeline',
                paging: withCuratedPipelinePaging(
                  shares.paging.pipeline,
                  curatedPipelines,
                ),
              },
            ]
          : []
        : activeFilter === 'app'
          ? []
          : [{ kind: activeFilter, paging: shares.paging[activeFilter] }];
  // Rows the server matched are kept as matched (`searchKeepingServerMatches`).
  const servedQuery = catalog?.paging.query ?? null;
  const serverRowIds = useMemo(() => {
    const ids = new Set<string>();
    const trimmedQuery = deferredQuery.trim();
    if (
      servedQuery !== null &&
      servedQuery !== '' &&
      trimmedQuery.slice(0, 100) === servedQuery
    ) {
      for (const item of catalog?.publicEntries ?? [])
        ids.add(publicShareEntry(item).id);
    }
    const curatedQuery = curatedPipelines.query.q?.trim() ?? '';
    if (
      trimmedQuery !== '' &&
      curatedQuery === trimmedQuery &&
      !curatedPipelines.loading
    ) {
      for (const row of curatedPipelines.rows) {
        const id = unifiedEntryIdForRef({
          type: 'curated-pipeline',
          key: row.key,
        });
        if (id !== null) ids.add(id);
      }
    }
    return ids;
  }, [
    catalog?.publicEntries,
    curatedPipelines.loading,
    curatedPipelines.query.q,
    curatedPipelines.rows,
    deferredQuery,
    servedQuery,
  ]);
  const results = useMemo(
    (): RankedResults =>
      searchKeepingServerMatches(visible, deferredQuery, serverRowIds),
    [visible, deferredQuery, serverRowIds],
  );
  const searchActive = deferredQuery.trim() !== '';
  const [statusError, setStatusError] = useState<string | null>(null);
  const entryStatusStates = useMemo(
    () => marketplaceStatusStates(entries, cloudEntries, installedStatus.state),
    [entries, cloudEntries, installedStatus.state],
  );
  const {
    pendingKeys: statusPendingKeys,
    refresh: refreshInstalledStatus,
    setStatus: setInstalledStatus,
    uninstall: uninstallInstalled,
    canUninstall,
  } = installedStatus;
  const recoverInstalledStatus =
    computer.connection === 'live' && installedStatus.state.kind === 'error'
      ? refreshInstalledStatus
      : undefined;
  const refreshAccountConnections = cloudMcp?.refreshConnections;
  const getConnectionReadStarted = cloudMcp?.getConnectionReadStarted;
  useLayoutEffect(() => {
    mcpStartRequests?.setCatalogRefresh(
      refreshAccountConnections,
      getConnectionReadStarted,
    );
    return () => mcpStartRequests?.setCatalogRefresh(undefined);
  }, [mcpStartRequests, refreshAccountConnections, getConnectionReadStarted]);
  // OAuth callbacks and focus use the same read as manual recovery while
  // a saved Add waits for the account list.
  useMcpCatalogRefresh(
    cloudMcp?.canConnect === true,
    mcpStartRequests?.refreshForCatalogEvent ?? refreshAccountConnections,
    discoveryEnabled,
  );
  useLayoutEffect(
    () => () => mcpStartRequests?.clearAttempts(),
    [mcpStartRequests],
  );
  useEffect(() => {
    if (cloudMcp)
      mcpStartRequests?.observeAccounts(
        cloudMcp.connections,
        cloudMcp.connectionRead,
      );
  }, [cloudMcp, mcpStartRequests]);
  // The synced caller rebuilds `syncControls` every render; depend on its
  // stable callback so `entryStatus` keeps its identity.
  const refreshSynced = syncControls?.refresh;
  const reloadInventory = useCallback((): void => {
    // Refresh stored lanes through the desktop's existing sync path.
    if (refreshSynced) {
      refreshSynced();
      return;
    }
    retryInventory?.();
  }, [refreshSynced, retryInventory]);
  // Row removal acts on the selected computer behind the shared confirmation
  // (CAN-7442); without a live computer the row menu offers no removal item
  // (CAN-4840). Dispatch and status outcomes share one identity: withdrawing
  // inventory proof retires it even if the same install is reverified later.
  const computerScope = JSON.stringify([computer.generation, matchedInstallId]);
  const actionScope = useMemo(
    () => ({ computerScope, computerEpoch, viewerId, viewerContextKey }),
    [computerScope, computerEpoch, viewerId, viewerContextKey],
  );
  // Account outcomes belong to the viewer and live leg, not desktop proof.
  const accountRemovalScope = useMemo(
    () => ({ computerEpoch, navigationAccountId, viewerId, viewerContextKey }),
    [computerEpoch, navigationAccountId, viewerId, viewerContextKey],
  );
  // Device outcomes survive a gap in proof for the same install, not an
  // inventory tombstone or a different install.
  const deviceRemovalScope = useMemo(
    () => ({ accountRemovalScope, removalInstallId }),
    [accountRemovalScope, removalInstallId],
  );
  const removalScopeFor = useCallback(
    (target: InstalledItemUninstallTarget): object =>
      target.kind === 'account-mcp' ? accountRemovalScope : deviceRemovalScope,
    [accountRemovalScope, deviceRemovalScope],
  );
  const authorizedTargets = useMemo(() => {
    const targets = marketplaceMutationTargets(
      entryStatusStates,
      canUninstall,
      matchedInstallId !== null,
    );
    return {
      scope: actionScope,
      removalScopeFor,
      ...targets,
      // Even in cloud-only mode a stale cached row must name a listed item.
      addListings: cloudEntries ?? entries,
      uninstallInstalled,
    };
  }, [
    actionScope,
    removalScopeFor,
    canUninstall,
    matchedInstallId,
    entryStatusStates,
    cloudEntries,
    entries,
    uninstallInstalled,
  ]);
  const currentTargets = useRef<typeof authorizedTargets | null>(null);
  useLayoutEffect(() => {
    currentTargets.current = authorizedTargets;
    return () => {
      currentTargets.current = null;
    };
  }, [authorizedTargets]);
  const entryStatus = useMemo((): NonNullable<
    CustomizeTabSectionsProps['entryStatus']
  > => {
    return {
      states: entryStatusStates,
      pendingKeys: statusPendingKeys,
      onSetStatus: (target, status) =>
        dispatchMarketplaceStatus(
          authorizedTargets,
          currentTargets.current,
          setInstalledStatus,
          () => setStatusError(null),
          target,
          status,
        ),
      onError: setStatusError,
      statusRetry: recoverInstalledStatus
        ? {
            refresh: (): void => {
              if (currentTargets.current?.scope === actionScope)
                recoverInstalledStatus();
            },
          }
        : {},
      removalOutcome: {
        scopeFor: removalScopeFor,
        canConfirm: (target) =>
          authorizedTargets.remove.has(installedItemTargetKey(target)),
      },
      // Success can leave no removable rows. Refresh from the currently
      // committed binding, but never from a callback for a retired scope.
      onUninstalled: (): void => {
        const current = currentTargets.current;
        if (
          current?.scope === actionScope &&
          current.removalScopeFor === removalScopeFor
        )
          reloadInventory();
      },
      ...(authorizedTargets.remove.size > 0
        ? {
            onUninstall: (
              target: InstalledItemUninstallTarget,
              companions,
            ): ReturnType<typeof dispatchMarketplaceUninstall> =>
              dispatchMarketplaceUninstall(
                authorizedTargets,
                currentTargets.current,
                () => setStatusError(null),
                target,
                companions,
              ),
            removalScope: computerScope,
          }
        : {}),
      statusScope: actionScope,
      // The row's confirmation lists the linked copies it removes from this
      // snapshot, as the desktop does (CAN-9864).
      snapshot: installedStatus.state,
      onWarning: (message: string): void => {
        toasts.add({ type: 'warning', message });
      },
    };
  }, [
    installedStatus.state,
    toasts,
    entryStatusStates,
    statusPendingKeys,
    recoverInstalledStatus,
    setInstalledStatus,
    reloadInventory,
    computerScope,
    removalScopeFor,
    actionScope,
    authorizedTargets,
  ]);
  const browseGroups = useMemo(
    () =>
      buildMarketplaceBrowseGroups(results, {
        installedStatusStates: entryStatusStates,
      }),
    [entryStatusStates, results],
  );
  const activeBrowseGroup = useMemo(
    () => browseGroups.find((group) => group.id === browseSectionId) ?? null,
    [browseGroups, browseSectionId],
  );
  const openBrowseGroup = useCallback(
    (sectionId: PluginsDiscoverySectionId): void => {
      setCategoryQuery('');
      setBrowseSectionId(sectionId);
    },
    [setBrowseSectionId, setCategoryQuery],
  );
  const closeBrowseGroup = useCallback((): void => {
    setBrowseSectionId(null);
    setCategoryQuery('');
  }, [setBrowseSectionId, setCategoryQuery]);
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
  // Only rows the server matched override the shared search: a locally
  // ranked grouped row would also admit listings its query never matched,
  // once All search offers each listing as its own row.
  const serverMatchedIds = useMemo(() => [...serverRowIds], [serverRowIds]);
  const guestGate = useGuestGate();
  const hasCloudMcp = cloudMcp !== null;
  const needsYouSignInTargets = useMemo(
    (): readonly AccountMcpConnectionTarget[] =>
      (cloudMcp?.connections ?? []).map(
        (connection): AccountMcpConnectionTarget =>
          connectionTargetOf(
            `mcp-local:${connection.serverKey}/${connection.configId}`,
            curatedMcpServers.find(
              (server): boolean => server.key === connection.serverKey,
            ) ?? null,
            connection,
            connection.status === 'CONNECTED'
              ? 'connected'
              : connection.status === 'REAUTH_REQUIRED'
                ? 'reauth_required'
                : 'not_connected',
          ),
      ),
    [cloudMcp?.connections, curatedMcpServers],
  );
  const needsYouSignIn = useAccountMcpConnectionStart(
    needsYouSignInTargets,
    refreshAccountConnections,
    { cancelOnUnmount: true, startRequests: mcpStartRequests },
  );
  const [needsYouSignInAccount, setNeedsYouSignInAccount] = useState<{
    scope: string;
    connectionId: string;
    /** The panel entry Sign in opened, and the start it owns. */
    entryId: string;
    targetKey: string;
  } | null>(null);
  const previousSignInScope = useRef({
    scope: mcpScope,
    targets: needsYouSignInTargets,
  });
  const {
    cancelAuthorization: cancelNeedsYouSignIn,
    detach: detachNeedsYouSignIn,
    reset: resetNeedsYouSignIn,
  } = needsYouSignIn;
  // Only the panel Sign in opened, still showing that account, shares its
  // start. Once no panel does (closed, moved to another entry, or a refresh
  // removed the account), stop waiting on it: a late reply must not take
  // the person into a sign-in they can no longer see.
  const handsNeedsYouSignIn =
    needsYouSignInAccount !== null &&
    needsYouSignInAccount.scope === mcpScope &&
    needsYouSignInAccount.entryId === mcpPanelEntry?.id &&
    mcpPanelServer !== null &&
    needsYouSignInAccount.connectionId === mcpPanelServer.connection?.id &&
    cloudMcp !== null &&
    !targetIsOpen;
  const handedNeedsYouSignIn = useRef(handsNeedsYouSignIn);
  useLayoutEffect((): void => {
    const handed = handedNeedsYouSignIn.current;
    handedNeedsYouSignIn.current = handsNeedsYouSignIn;
    if (handed && !handsNeedsYouSignIn && needsYouSignInAccount !== null) {
      detachNeedsYouSignIn(needsYouSignInAccount.targetKey);
      // A token or client secret typed there and never submitted goes with
      // the panel: the next Sign in must not send it.
      resetNeedsYouSignIn(needsYouSignInAccount.targetKey);
    }
  }, [
    handsNeedsYouSignIn,
    needsYouSignInAccount,
    detachNeedsYouSignIn,
    resetNeedsYouSignIn,
  ]);
  useLayoutEffect((): void => {
    const previous = previousSignInScope.current;
    if (previous.scope !== mcpScope) {
      for (const target of previous.targets) {
        cancelNeedsYouSignIn(target.key);
        resetNeedsYouSignIn(target.key);
      }
    }
    previousSignInScope.current = {
      scope: mcpScope,
      targets: needsYouSignInTargets,
    };
  }, [
    mcpScope,
    needsYouSignInTargets,
    cancelNeedsYouSignIn,
    resetNeedsYouSignIn,
  ]);
  const openNeedsYouConnect = useCallback<McpNeedsYouHost['openConnect']>(
    async (serverKey, desktopOnly): Promise<boolean | undefined> => {
      if (!cloudMcp?.canConnect || cloudMcp.phase !== 'ready') return false;
      let curated = curatedMcpServers.find(
        (server): boolean => server.key === serverKey,
      );
      if (desktopOnly && (!curated || !curatedMcpDesktopOnly(curated))) {
        const generation = detailSelectionGeneration.current;
        const refreshed = await cloudMcp.refreshCuratedServers?.();
        if (
          !desktopOnly.isCurrent() ||
          detailSelectionGeneration.current !== generation
        )
          return;
        curated = refreshed?.find(
          (server): boolean =>
            server.key === serverKey && curatedMcpDesktopOnly(server),
        );
      }
      // The list's own id for this connector, so the panel resolves the
      // catalog entry with its integration and versions.
      const id = unifiedEntryIdForRef({ type: 'curated-mcp', key: serverKey });
      if (!curated || id === null) return false;
      selectMcpPanelEntry({
        id,
        ref: { type: 'curated-mcp', key: serverKey },
        name: curated.name,
        serverKey,
      });
      return true;
    },
    [cloudMcp, curatedMcpServers, selectMcpPanelEntry],
  );
  const openNeedsYouAccount = useCallback(
    (serverKey: string, connectionId: string): void => {
      const connection = cloudMcp?.connections.find(
        (row): boolean =>
          row.id === connectionId && row.serverKey === serverKey,
      );
      if (!connection) return;
      selectMcpPanelEntry({
        id: `mcp-local:${serverKey}/${connection.configId}`,
        ref: {
          type: 'local-mcp',
          serverId: serverKey,
          configId: connection.configId,
        },
        name: connection.displayName,
        serverKey,
      });
    },
    [cloudMcp, selectMcpPanelEntry],
  );
  const mcpNeedsYou = useMcpNeedsYouHost({
    catalog: cloudMcp,
    deviceRows: desktopMcpRows,
    openConnect: openNeedsYouConnect,
    openAccount: openNeedsYouAccount,
    signIn: (connectionId): void => {
      const connection = cloudMcp?.connections.find(
        (row): boolean => row.id === connectionId,
      );
      if (!connection) return;
      const curated = curatedMcpServers.find(
        (server): boolean => server.key === connection.serverKey,
      );
      const target =
        cloudMcp?.canConnect &&
        cloudMcp.phase === 'ready' &&
        connection.enabled !== false &&
        connection.status === 'REAUTH_REQUIRED' &&
        (connection.kind !== 'CURATED' ||
          (curated && !curatedMcpDesktopOnly(curated)))
          ? needsYouSignInTargets.find(
              (candidate): boolean =>
                candidate.serverKey === connection.serverKey &&
                candidate.configId === connection.configId,
            )
          : undefined;
      if (!target) {
        // Pending, disconnected, or the server asks for a sign-in this list
        // doesn't show yet: open the account, whose own controls log in, and
        // re-read it so they match the server.
        openNeedsYouAccount(connection.serverKey, connectionId);
        void cloudMcp?.refreshConnections();
        return;
      }
      setNeedsYouSignInAccount({
        scope: mcpScope,
        connectionId,
        entryId: `mcp-local:${connection.serverKey}/${connection.configId}`,
        targetKey: target.key,
      });
      const signInState = needsYouSignIn.stateFor(target);
      if (
        signInState.canStart &&
        !signInState.needsToken &&
        !signInState.needsClient &&
        !signInState.needsEndpoint &&
        target.authMode !== 'BEARER' &&
        target.connectionRequiresAuth !== false &&
        !curated?.requiredConfigFields?.length
      )
        void needsYouSignIn.start(target);
      openNeedsYouAccount(connection.serverKey, connectionId);
    },
  });
  const openEntry = useCallback(
    (entry: UnifiedPluginEntry) => {
      if (hasCloudMcp && opensMcpConnectionPanel(entry, mcpRows)) {
        const ref = entry.ref;
        const serverKey =
          ref.type === 'curated-mcp'
            ? ref.key
            : ref.type === 'local-mcp'
              ? findAccountMcpRow(mcpRows, ref.serverId, ref.configId)
                  ?.accountConnection?.serverKey
              : undefined;
        selectMcpPanelEntry({ id: entry.id, ref, name: entry.name, serverKey });
        return;
      }
      detailSelectionGeneration.current += 1;
      // A curated template opens in its preview, as on desktop; reading its
      // content needs an account.
      if (entry.ref.type === 'curated-pipeline') {
        if (guest)
          guestGate.interceptSignIn({
            ...CURATED_PIPELINE_SIGN_IN_PROMPT,
            callbackUrl: currentGuestReturnPath(),
          });
        else {
          setCuratedPreviewKey(entry.ref.key);
          setCuratedPreviewMounted(true);
        }
        return;
      }
      const connector = providerConnectorPanelName(entry);
      if (connector !== null) {
        setConnectorPanelName(connector);
        return;
      }
      const path = entryPath(entry, mcpRows);
      if (path) router.push(remoteControlMarketplaceDetailPath(path));
    },
    [
      guest,
      guestGate,
      hasCloudMcp,
      mcpRows,
      router,
      selectMcpPanelEntry,
      setConnectorPanelName,
      setCuratedPreviewKey,
      setCuratedPreviewMounted,
    ],
  );
  const interceptEntryAction = useCallback(
    (path: string | null): boolean =>
      guestGate.interceptSignIn({
        title: 'Log in to continue',
        body: 'Log in to add this item.',
        callbackUrl: path
          ? remoteControlMarketplaceDetailPath(path)
          : currentGuestReturnPath(),
      }),
    [guestGate],
  );
  const requestEntryConnection = useCallback(
    (entry: UnifiedPluginEntry): void => {
      if (!interceptEntryAction(entryPath(entry, mcpRows))) openEntry(entry);
    },
    [interceptEntryAction, mcpRows, openEntry],
  );
  const requestEntryAction = useCallback(
    (entry: UnifiedPluginEntry): void => {
      const path = entryPath(entry, mcpRows);
      if (interceptEntryAction(path)) return;
      // A plugin's Add installs on the selected computer from its detail
      // page, which starts it once the connection is live (CAN-7442).
      const current = currentTargets.current;
      if (
        path &&
        currentComputerEpoch.current === computerEpoch &&
        current?.scope === actionScope
      ) {
        const target = resolveMarketplaceAddListing(entry, current.addListings);
        const href =
          target === null
            ? null
            : computer.stageAddIntent(
                remoteControlMarketplaceDetailPath(path),
                target,
              );
        if (href !== null) {
          router.push(href);
          return;
        }
      }
      openEntry(entry);
    },
    [
      interceptEntryAction,
      mcpRows,
      openEntry,
      computer,
      computerEpoch,
      actionScope,
      router,
    ],
  );

  // A requirement chip names the integration card a multi-key plugin needs;
  // it opens that card the way the card itself opens (REG-3033).
  const openEntryId = useCallback(
    (entryId: string): void => {
      const entry = entries.find((candidate) => candidate.id === entryId);
      if (entry) openEntry(entry);
    },
    [entries, openEntry],
  );
  const mcpRowActions = useMemo((): CustomizeMcpRowActions => {
    const gate = NO_DESKTOP_MCP_GATE;
    const rowOf = (
      entry: UnifiedPluginEntry,
    ): RemoteControlMcpServerRow | undefined => {
      const [only, ...others] = entry.integration?.connections ?? [];
      const serverId =
        entry.ref.type === 'local-mcp'
          ? entry.ref.serverId
          : others.length === 0
            ? only?.serverId
            : undefined;
      return mcpRows.find((row) => row.id === serverId);
    };
    return {
      formatTimestamp: formatRelativeTime,
      onError: (message) => toasts.add({ type: 'error', message }),
      test: (entry) => {
        if ((entry.connection ?? entry.aggregateConnection)?.provider)
          return { available: false, reason: MCP_MANAGEMENT_REASONS.provider };
        if ((entry.connection ?? entry.aggregateConnection)?.disabled)
          return {
            available: false,
            reason: 'Enable this server before testing its connection.',
          };
        if (mcpHasMultipleTargets(entry))
          return {
            available: true,
            target: undefined,
            run: async () => {
              openEntry(entry);
              return 'opened' as const;
            },
          };
        const reason =
          remoteControlMcpGateReason(gate) ??
          (rowOf(entry) && entry.placement === 'desktop'
            ? undefined
            : MCP_MANAGEMENT_REASONS.noTarget);
        return {
          available: false,
          reason: reason ?? MCP_MANAGEMENT_REASONS.noTarget,
        };
      },
      // A device server's details here only point to its desktop, with no
      // test or configuration picker; its Reconnect stays on the desktop.
      reconnectsInDetails: (entry) => !mcpRowHasDeviceServer(entry),
      // A row with Cloud account connections opens the account panel, which
      // only removes those; its device server is deleted from the desktop app.
      removesDeviceServer: (entry) =>
        !(
          hasCloudMcp &&
          opensMcpConnectionPanel(entry, mcpRows) &&
          (entry.integration?.connections.some(
            (connection) => connection.binding === 'account',
          ) ??
            entry.placement !== 'desktop')
        ),
      // A device server signs in on its desktop; an account connection signs
      // in through the same flow its card opens.
      connect: (entry) =>
        entry.placement === 'desktop'
          ? { available: false, reason: MCP_MANAGEMENT_REASONS.desktopOnly }
          : { available: true, run: () => requestEntryConnection(entry) },
      edit: (entry) => {
        if (entry.placement === 'desktop')
          return {
            available: false,
            reason: MCP_MANAGEMENT_REASONS.desktopOnly,
          };
        if (mcpHasMultipleTargets(entry))
          return { available: true, run: () => openEntry(entry) };
        const connectionId =
          entry.integration?.connections[0]?.accountConnectionId;
        const connection = accountConnections?.find((candidate) =>
          connectionId !== undefined
            ? candidate.id === connectionId
            : entry.ref.type === 'local-mcp' &&
              candidate.serverKey === entry.ref.serverId &&
              candidate.configId === entry.ref.configId,
        );
        return connection && cloudMcp?.canConnect
          ? {
              available: true,
              run: () => setMcpAccountEditor({ connection, scope: mcpScope }),
            }
          : { available: false, reason: MCP_MANAGEMENT_REASONS.noTarget };
      },
    };
  }, [
    hasCloudMcp,
    mcpRows,
    accountConnections,
    cloudMcp?.canConnect,
    mcpScope,
    setMcpAccountEditor,
    openEntry,
    requestEntryConnection,
    toasts,
  ]);
  const hrefForEntry = useCallback(
    (entry: UnifiedPluginEntry): string | undefined =>
      publicEntryHref(entry) ?? entryPath(entry, mcpRows) ?? undefined,
    [mcpRows],
  );
  const renderSharedActions = useCallback<
    NonNullable<
      ComponentProps<typeof CustomizeTabSections>['renderSharedActions']
    >
  >(
    (entry, renderRow) => {
      const ref = entry.ref;
      const resource =
        ref.type === 'shared-skill'
          ? (() => {
              const share = shares.skills.find((row) => row.id === ref.skillId);
              return share && sharedDetailUnshare('skill', share, share.id);
            })()
          : ref.type === 'shared-collection'
            ? (() => {
                const share = shares.collections.find(
                  (row) => row.id === ref.collectionId,
                );
                return (
                  share && sharedDetailUnshare('collection', share, share.id)
                );
              })()
            : ref.type === 'shared-agent'
              ? (() => {
                  const share = shares.agents.find(
                    (row) => row.id === ref.agentId,
                  );
                  return share && sharedDetailUnshare('agent', share, share.id);
                })()
              : ref.type === 'shared-plugin'
                ? (() => {
                    const share = shares.plugins.find(
                      (row) => row.externalId === ref.pluginId,
                    );
                    return (
                      share &&
                      sharedDetailUnshare('plugin', share, share.externalId)
                    );
                  })()
                : undefined;
      return resource ? (
        <RemoteControlUnshareRow resource={resource} renderRow={renderRow} />
      ) : null;
    },
    [shares.skills, shares.collections, shares.agents, shares.plugins],
  );
  // An item created from the Add menu opens its detail, as its row would.
  const openCreatedCustomItem = useOpenCreatedCustomItem(entries, openEntry);

  const inventoryStatus =
    inventory && syncControls ? (
      <MarketplaceInventoryStatus
        inventory={inventory}
        syncControls={{ ...syncControls, refresh: reloadInventory }}
      />
    ) : null;
  // Notices about the data this renders, shown above it.
  const dataNotices =
    failedCloudLists !== null ||
    cloudPhase === 'error' ||
    statusError !== null ? (
      <>
        {statusError !== null && (
          <Notice
            errorSource="plugins-installed-status-error"
            intent="destructive"
            data-testid="plugins-installed-status-error"
            onDismiss={() => setStatusError(null)}
          >
            {statusError}
          </Notice>
        )}
        {failedCloudLists !== null && (
          <Notice
            intent="attention"
            data-testid="plugins-cloud-lists-error"
            actions={
              <NoticeButton onClick={retryCloudLists}>Try again</NoticeButton>
            }
          >
            {`Couldn’t load ${failedCloudLists}.`}
          </Notice>
        )}
        {cloudPhase === 'error' && (
          <Notice
            intent="attention"
            data-testid="plugins-cloud-mcp-error"
            actions={
              <NoticeButton onClick={cloudMcp?.retry}>Try again</NoticeButton>
            }
          >
            Couldn’t load your account’s MCP servers.
          </Notice>
        )}
      </>
    ) : null;
  // The page hides its header while a category page is open; a category that
  // no longer exists closes it.
  useEffect(() => {
    if (chrome === 'outside' && browseSectionId !== null && !activeBrowseGroup)
      setBrowseSectionId(null);
  }, [activeBrowseGroup, browseSectionId, chrome, setBrowseSectionId]);

  // Saved public pipelines the server matched keep their place, as in
  // discovery; the typed query narrows the desktop inventory locally.
  const ownedPipelineResults = searchKeepingServerMatches(
    filterMarketplaceEntries(entries.filter(isOwnedPipelineEntry), {
      kindFilter: 'pipeline',
      pipelineFilters: pipelineFilterValues,
    }),
    deferredQuery,
    serverRowIds,
  );
  const ownedPipelines = [
    ...ownedPipelineResults.installed,
    ...ownedPipelineResults.pipelines,
  ];

  // What follows the list. New Customize holds it back with the list while
  // the first reads are on their way; off, it renders after the list.
  const listFooter = (
    <>
      {cloudPaging.map(({ kind, paging }) =>
        paging?.hasMore ? (
          <div className="pt-6" key={kind}>
            <Button
              variant="secondary"
              size="md"
              onClick={paging.loadMore}
              disabled={paging.loadingMore}
              aria-busy={paging.loadingMore}
              data-testid={`plugins-${kind === 'automation' ? 'automations' : 'shared'}-load-more`}
            >
              <BusyLabel busy={paging.loadingMore}>
                {`Show more ${cloudListNames(new Set([kind]))}`}
              </BusyLabel>
            </Button>
          </div>
        ) : null,
      )}
      {workflowsListed && curatedPipelines.error && (
        <div className="pt-6">
          <CuratedCatalogNotice
            error={curatedPipelines.error}
            stale={false}
            onRetry={curatedPipelines.onRefresh}
            cloudDisplayName={`${brand.displayName} Cloud`}
          />
        </div>
      )}
      {catalog &&
        activeFilter !== 'all' &&
        catalog.paging.status === 'available' &&
        (catalog.paging.page > 1 || catalog.paging.hasNextPage) && (
          <nav
            aria-label={`${CUSTOMIZE_LABEL} pages`}
            data-testid="plugins-pager"
            className="pt-8 flex items-center justify-between gap-4 text-s"
          >
            {catalog.paging.page > 1 ? (
              <Link
                rel="prev"
                data-testid="plugins-page-prev"
                href={marketplacePagerPath(
                  ui.servedTab,
                  catalog.paging.query,
                  catalog.paging.page - 1,
                  { discover: ui.discover },
                  pagerParams,
                )}
                className="focus-ring rounded-md px-2 py-1 font-medium fg-secondary hover:fg-primary"
              >
                Previous
              </Link>
            ) : (
              <span />
            )}
            <span className="fg-tertiary">{`Page ${catalog.paging.page}`}</span>
            {catalog.paging.hasNextPage ? (
              <Link
                rel="next"
                data-testid="plugins-page-next"
                href={marketplacePagerPath(
                  ui.servedTab,
                  catalog.paging.query,
                  catalog.paging.page + 1,
                  { discover: ui.discover },
                  pagerParams,
                )}
                className="focus-ring rounded-md px-2 py-1 font-medium fg-secondary hover:fg-primary"
              >
                Next
              </Link>
            ) : (
              <span />
            )}
          </nav>
        )}
    </>
  );

  return (
    <>
      {pipelinesHome ? (
        <>
          {chrome === 'inline' && (
            <RemoteControlPipelinesHeader
              ui={ui}
              status={inventoryStatus}
              notices={notice}
            />
          )}
          {dataNotices}
          <RemoteControlPipelinesList
            entries={ownedPipelines}
            filters={
              ownedPipelines.length > 0 || pipelineFiltersActive ? (
                <PluginsPipelineFilters
                  values={pipelineFilterValues}
                  onChange={setPipelineFilterValues}
                  sources={OWNED_PIPELINE_FILTER_SOURCES}
                />
              ) : undefined
            }
            onOpen={openEntry}
            loading={phase === 'loading'}
            error={phase === 'error'}
            onRetry={reloadInventory}
            searchActive={searchActive}
            filtersActive={pipelineFiltersActive}
          />
          {shares.paging.pipeline?.hasMore && (
            <Button
              variant="secondary"
              size="md"
              onClick={shares.paging.pipeline.loadMore}
              disabled={shares.paging.pipeline.loadingMore}
              aria-busy={shares.paging.pipeline.loadingMore}
              data-testid="plugins-shared-load-more"
            >
              <BusyLabel busy={shares.paging.pipeline.loadingMore}>
                Show more workflows
              </BusyLabel>
            </Button>
          )}
          <RemoteControlCuratedPipelines
            cloudDisplayName={`${brand.displayName} Cloud`}
            seed={
              guest
                ? (catalog?.curatedPipelines ?? {
                    version: 1,
                    data: [],
                    nextCursor: null,
                  })
                : undefined
            }
          />
        </>
      ) : activeBrowseGroup ? (
        <Stack gap="group" data-testid="plugins-category-page">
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
          <PageHeader
            inset="none"
            title={activeBrowseGroup.title}
            description={`Browse all ${activeBrowseGroup.title.toLowerCase()} capabilities.`}
          />
          <PageSearchRow>
            <MarketplaceSearchField
              inputRef={categorySearchRef}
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
              selectedEntryId={null}
              hrefForEntry={publicEntryHref}
              onSelectEntry={openEntry}
              onAddEntry={requestEntryAction}
              onConnectEntry={requestEntryAction}
              onOpenEntryId={openEntryId}
              entryStatus={entryStatus}
              emptyMessage="Nothing matches your search."
              McpServerLogoComponent={WebMcpServerLogo}
            />
          </div>
        </Stack>
      ) : (
        <>
          {chrome === 'inline' ? (
            <MarketplaceHeader
              ui={ui}
              tabs={headerTabs}
              activeFilter={activeFilter}
              canAddCustomServer={cloudMcp?.canConnect === true}
              marketplaceSourceAddEnabled={tabs.some(
                (tab) => tab.id === 'sources',
              )}
              onFilterChange={onFilterChange}
              status={inventoryStatus}
              notices={
                notice || dataNotices !== null ? (
                  <div
                    className="flex flex-col gap-2"
                    data-testid="plugins-marketplace-notices"
                  >
                    {notice}
                    {dataNotices}
                  </div>
                ) : null
              }
            />
          ) : dataNotices !== null ? (
            <div
              className="pt-6 flex flex-col gap-2"
              data-testid="plugins-marketplace-data-notices"
            >
              {dataNotices}
            </div>
          ) : null}
          {(catalog?.paging.status === 'unavailable' ||
            (catalog?.paging.workflowLanes &&
              !catalog.paging.totalsComplete)) && (
            <div className="pt-6">
              <Notice
                intent="attention"
                data-testid="plugins-public-catalog-unavailable"
                actions={
                  <NoticeButton onClick={() => router.refresh()}>
                    Try again
                  </NoticeButton>
                }
              >
                Some public results couldn’t load. Counts and remaining pages
                may be incomplete.
              </Notice>
            </div>
          )}
          {
            <>
              {truncated && (
                <div className="pt-6 empty:hidden">
                  <Surface
                    role="note"
                    data-testid="plugins-marketplace-truncated"
                    variant="subtle"
                  >
                    <div className="px-4 py-3 text-s fg-secondary">
                      {entries.length === 0
                        ? `${CUSTOMIZE_LABEL} items were omitted because the response exceeded the portal transfer limit.`
                        : `Some ${CUSTOMIZE_LABEL} items were omitted to fit the portal transfer limit. Open the desktop app for the full list.`}
                    </div>
                  </Surface>
                </div>
              )}
              <div className="pt-4" data-testid="plugins-results-scroll">
                <CustomizeTabSections
                  mcpNeedsYou={!guest && hasCloudMcp ? mcpNeedsYou : undefined}
                  brandName={brand.displayName}
                  ownershipAvailable={viewerId !== null}
                  renderSharedActions={renderSharedActions}
                  tab={activeFilter}
                  entries={entries}
                  workflowActions={workflowActions}
                  mcpRowActions={mcpRowActions}
                  query={deferredQuery}
                  onClearSearch={(): void => {
                    ui.setQuery('');
                    ui.searchRef.current?.focus();
                  }}
                  searchMatchedEntryIds={
                    serverRowIds.size > 0 ? serverMatchedIds : undefined
                  }
                  installedInventory={
                    installedInventory ??
                    (inventory
                      ? syncedCustomizeInventoryState(inventory, activeFilter)
                      : 'unavailable')
                  }
                  agentsAvailable={tabs.some((tab) => tab.id === 'agent')}
                  projectTemplatesAvailable={tabs.some(
                    (tab) => tab.id === 'blueprint',
                  )}
                  pipelineFilters={pipelineFilters}
                  contextKey={JSON.stringify([
                    computer.deviceId,
                    computer.generation,
                    contextEnabled
                      ? contextLoaded
                        ? workspaceContext
                        : null
                      : 'host',
                  ])}
                  hrefForEntry={hrefForEntry}
                  onSelectEntry={openEntry}
                  onAddEntry={requestEntryAction}
                  onConnectEntry={requestEntryAction}
                  onOpenEntryId={openEntryId}
                  entryStatus={entryStatus}
                  installedStatusFilter={ui.installedStatusFilter}
                  installedStatusInventory={
                    installedStatus.state.kind === 'unsupported'
                      ? 'unavailable'
                      : installedStatus.state.kind
                  }
                  installedStatusSnapshot={ui.installedStatusSnapshot}
                  onInstalledStatusSnapshotChange={
                    ui.setInstalledStatusSnapshot
                  }
                  installedExpanded={ui.installedExpanded}
                  onInstalledExpandedChange={ui.setInstalledExpanded}
                  focusSection={ui.focusInstalled ? 'installed' : null}
                  onFocusSectionSettled={ui.settleInstalledFocus}
                  // The account's MCP connections join the installed rows
                  // after their own read; a failed read stops the wait too.
                  // Only tabs that list them wait, and only on the first read:
                  // a retry or re-read keeps the list on screen.
                  installedRowsPending={
                    !cloudFirstReadDone &&
                    cloudPhase === 'loading' &&
                    marketplaceTabListsAccountMcp(activeFilter)
                  }
                  onExpandBrowseGroup={(id) =>
                    openBrowseGroup(
                      id.startsWith('category-')
                        ? `category-${id.slice(9)}`
                        : 'suggested',
                    )
                  }
                  onRetryInventory={reloadInventory}
                  installedUnavailable={{
                    title: 'Desktop installed items aren’t available',
                    // The guest copy names the step its button takes; a
                    // signed-in account connects from the page banner.
                    body: guest
                      ? 'Log in, then connect a desktop to see its installed items.'
                      : 'Browse and your account’s available items are listed here. Connect a desktop to see its installed items.',
                    action: guest ? (
                      <Button
                        variant="secondary"
                        size="md"
                        onClick={() =>
                          guestGate.interceptSignIn({
                            title: 'Log in to continue',
                            body: 'Log in to connect a desktop.',
                            callbackUrl: currentGuestReturnPath(),
                          })
                        }
                      >
                        Log in
                      </Button>
                    ) : // A pairable desktop's Connect desktop is the page
                    // banner's; one button, not two (CAN-4261).
                    undefined,
                  }}
                  browseActions={
                    <PluginsPipelineFilters
                      values={pipelineFilterValues}
                      onChange={setPipelineFilterValues}
                    />
                  }
                  McpServerLogoComponent={WebMcpServerLogo}
                  afterList={discoveryEnabled ? listFooter : undefined}
                />
              </div>
              {discoveryEnabled ? null : listFooter}
            </>
          }
        </>
      )}
      {addCustomMcpOpen && cloudMcp?.canConnect ? (
        <RemoteControlAddCustomMcpDialog
          onRefresh={cloudMcp.refreshConnections}
          onClose={(): void => setAddCustomMcpOpen(false)}
          onCreated={openCreatedCustomItem}
        />
      ) : null}
      {mcpEditAccount !== null && (
        <RemoteControlMcpConnectionEditDialog
          open
          connection={mcpEditAccount}
          onOpenChange={(open) => {
            if (!open) setMcpAccountEditor(null);
          }}
          onSaved={() => {
            setMcpAccountEditor(null);
            void refreshAccountConnections?.().catch(() =>
              toasts.add({
                type: 'error',
                message: 'Couldn’t refresh account connections. Try again.',
              }),
            );
          }}
        />
      )}
      {targetNotice && cloudMcp !== null && !guest && (
        <Notice
          role="status"
          data-testid="account-mcp-navigation-notice"
          actions={
            <>
              <NoticeButton onClick={closeMcpNavigation}>Close</NoticeButton>
              {cloudMcp?.phase === 'error' && (
                <NoticeButton onClick={cloudMcp.retry}>Try again</NoticeButton>
              )}
            </>
          }
        >
          {targetNotice}
        </Notice>
      )}
      {targetIsOpen && targetedMcpServer && cloudMcp ? (
        <RemoteControlMcpConnectionPanel
          key={discoveryEnabled ? `${mcpScope}/${requestKey}` : requestKey}
          startRequests={mcpStartRequests}
          server={targetedMcpServer}
          desktopName={inventory?.device?.clientName ?? null}
          canConnect={cloudMcp.canConnect}
          onRefresh={cloudMcp.refreshConnections}
          onClose={closeMcpNavigation}
          workspaces={mcpWorkspaces}
        />
      ) : null}
      {(missingPanelRecovery || missingConnectionRecovery) &&
        recoveryServerKey && (
          <McpAccountControls
            serverName={mcpPanelEntry?.name ?? recoveryServerKey}
            connections={[]}
            selected={null}
            actions={null}
            details={null}
            addRecovery={missingPanelRecovery}
            connectionRecovery={missingConnectionRecovery}
          />
        )}
      {mcpPanelServer && cloudMcp && !targetIsOpen ? (
        <RemoteControlMcpConnectionPanel
          key={
            discoveryEnabled ? `${mcpScope}/${mcpPanelEntry?.id}` : undefined
          }
          startRequests={mcpStartRequests}
          server={mcpPanelServer}
          signIn={handsNeedsYouSignIn ? needsYouSignIn : undefined}
          desktopName={inventory?.device?.clientName ?? null}
          canConnect={cloudMcp.canConnect}
          onRefresh={cloudMcp.refreshConnections}
          onClose={(): void => selectMcpPanelEntry(null)}
          workspaces={mcpWorkspaces}
          versions={
            discoveryEnabled && selectedMcpEntry ? (
              <CustomizeMcpVersions
                entry={selectedMcpEntry}
                entries={entries}
                onOpenEntryId={openEntryId}
                canOpenEntry={(copy) => opensMcpConnectionPanel(copy, mcpRows)}
                renderFact={(children) => (
                  <Fact label="Other versions">{children}</Fact>
                )}
              />
            ) : undefined
          }
        />
      ) : null}
      {connectorPanelName !== null ? (
        <RemoteControlProviderConnectorPanel
          displayName={connectorPanelName}
          results={desktop.rows.providerConnectors}
          curatedMcpServers={curatedMcpServers}
          refreshing={syncControls?.refreshing ?? false}
          onRefresh={reloadInventory}
          onClose={(): void => setConnectorPanelName(null)}
        />
      ) : null}
      {curatedPreviewMounted ? (
        <RemoteControlCuratedPipelinePreview
          cloudDisplayName={`${brand.displayName} Cloud`}
          list={curatedPipelines}
          selectedKey={curatedPreviewKey}
          onSelect={(row): void => setCuratedPreviewKey(row.key)}
          onClose={(): void => setCuratedPreviewKey(null)}
        />
      ) : null}
    </>
  );
}

/** When the synced inventory was read, and the control to read it again. */
export function MarketplaceInventoryStatus({
  inventory,
  syncControls,
}: {
  readonly inventory: SyncedDesktopInventory;
  readonly syncControls: MarketplaceSyncControls;
}): JSX.Element {
  return (
    <div
      className="pt-2 flex flex-wrap items-center gap-3 text-xs fg-tertiary"
      data-testid="plugins-inventory-status"
    >
      <span data-testid="plugins-inventory-synced">
        {inventory.device?.clientName
          ? `Synced from ${inventory.device.clientName} `
          : 'Synced '}
        {inventory.syncedAt
          ? formatRelativeTime(inventory.syncedAt)
          : 'just now'}
      </span>
      <Button
        variant="ghost"
        size="compact"
        data-testid="plugins-inventory-refresh"
        onClick={syncControls.refresh}
        disabled={syncControls.refreshing}
      >
        {syncControls.refreshing ? 'Refreshing…' : 'Refresh'}
      </Button>
      {syncControls.degraded && (
        <span data-testid="plugins-inventory-degraded" role="status">
          Couldn&apos;t refresh. Showing the last synced inventory.
        </span>
      )}
    </div>
  );
}

export interface RemoteControlPluginsPageProps {
  viewerId?: string | null;
  viewerContextKey?: string | null;
  pipelinesHome?: boolean;
  /** The server-loaded public catalog; see {@link UnifiedMarketplace}. */
  catalog?: MarketplaceCatalogView | null;
  initialFilter?: RemoteControlPluginsFilter;
  /** No account: no session at all, or an anonymous browser session. */
  guest?: boolean;
  remoteControlEntitled?: boolean;
  /** Account MCP connections, resolved on the server for the principal. */
  accountMcpEnabled?: boolean;
  /** Shared custom agents, resolved on the server for the principal. */
  sharedAgentsEnabled?: boolean;
  /** Account principal plus the cloud marketplace flag, resolved on the server. */
  marketplaceSourcesEnabled?: boolean;
}

/**
 * The account's MCP catalog and connections. Rendered inside the lists'
 * data region, so it starts from the first screen's reads.
 */
function useMarketplaceCloudMcp(
  accountMcpEnabled: boolean,
): CloudMcpCatalog | null {
  const accountContext = useWorkspaceContextOrganizations();
  return useCloudMcpCatalog({
    scopeKey: JSON.stringify([
      accountContext.accountId,
      accountContext.workspaceContext,
    ]),
    enabled: accountMcpEnabled,
    guest: false,
  });
}

/** A failed OAuth callback, shown above the list until the next attempt. */
function useMcpCallbackNotice(accountMcpEnabled: boolean): ReactNode {
  const failure = useMcpCallbackFailure();
  return accountMcpEnabled && failure ? (
    <Notice
      errorSource="plugins-mcp-callback-error"
      intent="destructive"
      role="status"
      data-testid="plugins-mcp-callback-error"
      onDismiss={(): void => dismissMcpCallbackFailure(failure)}
    >
      <McpConnectFailureText failure={mcpConnectFailure(failure.code)} />
    </Notice>
  ) : null;
}

/** What every part of the page reads besides the visitor's own state. */
interface MarketplacePageContext {
  readonly viewerId: string | null;
  readonly viewerContextKey: string | null;
  readonly pipelinesHome: boolean;
  readonly ui: MarketplaceUi;
  /** The server-loaded public catalog; see {@link UnifiedMarketplace}. */
  readonly catalog: MarketplaceCatalogView | null;
  readonly accountMcpEnabled: boolean;
  readonly sharedAgentsEnabled: boolean;
  readonly marketplaceSourcesEnabled: boolean;
  readonly callbackNotice: ReactNode;
  /**
   * The marketplace lists the account's cloud catalog or the public catalog
   * whatever the desktop's state, so its title, search and tabs render
   * outside its data regions, from the first paint.
   */
  readonly listed: boolean;
}

/**
 * The Marketplace. For an account, its title, search and tabs, and the state
 * a visitor changes in them, render once, outside the data regions
 * (CAN-3751). The lists, the sync status and the desktop notices are data
 * regions: the server streams them in filled as soon as the first screen's
 * reads arrive.
 */
export function RemoteControlPluginsPage({
  viewerId = null,
  viewerContextKey = null,
  catalog = null,
  guest = false,
  initialFilter = 'all',
  remoteControlEntitled = true,
  accountMcpEnabled = false,
  sharedAgentsEnabled = false,
  marketplaceSourcesEnabled = false,
  pipelinesHome = false,
}: RemoteControlPluginsPageProps): JSX.Element {
  const params = useSearchParams();
  const hasAccountMcpTarget =
    params?.has('mcpServer') || params?.has('mcpConfig');
  const unavailableTarget =
    hasAccountMcpTarget && (guest || !accountMcpEnabled);
  // A guest is a different tree, not a flag on the account one: nothing below
  // `AccountRemoteControlPluginsPage` (session discovery, inventory, account MCP,
  // share and automation reads) may mount for a visitor with no account.
  const content = guest ? (
    <GuestRemoteControlPluginsPage
      catalog={catalog}
      initialFilter={initialFilter}
      pipelinesHome={pipelinesHome}
    />
  ) : (
    <AccountRemoteControlPluginsPage
      viewerId={viewerId}
      viewerContextKey={viewerContextKey}
      catalog={catalog}
      initialFilter={initialFilter}
      remoteControlEntitled={remoteControlEntitled}
      pipelinesHome={pipelinesHome}
      accountMcpEnabled={accountMcpEnabled}
      sharedAgentsEnabled={sharedAgentsEnabled}
      marketplaceSourcesEnabled={marketplaceSourcesEnabled}
    />
  );
  return (
    <>
      {unavailableTarget && (
        <Notice role="status" data-testid="account-mcp-navigation-unavailable">
          MCP settings are unavailable for this account
        </Notice>
      )}
      {content}
    </>
  );
}

const NO_REFRESH = (): Promise<void> => Promise.resolve();
const NO_RETRY = (): void => undefined;

/**
 * The Marketplace for a visitor with no account, rendered from the server's
 * seeds alone. It issues no client catalog request — not even for a lane the
 * server seeded empty — and never asks for a browser portal session.
 */
function GuestRemoteControlPluginsPage({
  catalog,
  initialFilter,
  pipelinesHome,
}: {
  catalog: MarketplaceCatalogView | null;
  initialFilter: RemoteControlPluginsFilter;
  pipelinesHome: boolean;
}): JSX.Element {
  // The curated MCP cards open the same panel an account sees; without an
  // account it explains that connecting needs one.
  const cloudMcp = useMemo(
    (): CloudMcpCatalog => ({
      phase: 'ready',
      curatedServers: catalog?.curatedMcpServers ?? NO_CURATED_MCP,
      connections: [],
      canConnect: false,
      refreshConnections: NO_REFRESH,
      retry: NO_RETRY,
    }),
    [catalog?.curatedMcpServers],
  );
  return (
    <RemoteControlPluginsMain>
      <UnifiedMarketplace
        catalog={catalog}
        initialFilter={initialFilter}
        guest
        pipelinesHome={pipelinesHome}
        cloudMcp={cloudMcp}
      />
    </RemoteControlPluginsMain>
  );
}

/**
 * The Marketplace for an account. Its title, search and tabs, and the state a
 * visitor changes in them, render once, outside the data regions (CAN-3751).
 */
function AccountRemoteControlPluginsPage({
  viewerId,
  viewerContextKey,
  pipelinesHome,
  catalog,
  initialFilter,
  remoteControlEntitled,
  accountMcpEnabled,
  sharedAgentsEnabled,
  marketplaceSourcesEnabled,
}: {
  readonly viewerId: string | null;
  readonly viewerContextKey: string | null;
  readonly catalog: MarketplaceCatalogView | null;
  readonly pipelinesHome: boolean;
  readonly initialFilter: RemoteControlPluginsFilter;
  readonly remoteControlEntitled: boolean;
  readonly accountMcpEnabled: boolean;
  readonly sharedAgentsEnabled: boolean;
  readonly marketplaceSourcesEnabled: boolean;
}): JSX.Element {
  const ui = useMarketplaceUiState(initialFilter, catalog, pipelinesHome);
  // The current rail row clicked on this root route (QA, 2026-10-23): the
  // route's tab again, in place, with the search typed into it cleared, as on
  // desktop. An open category is deeper, so the section mounts fresh
  // instead. A routed search lives in `?q=`, which the row's href drops.
  const { setFilter, setQuery, setInstalledStatusFilter, routed } = ui;
  useSidebarSectionRoot(
    useContext(PluginsSectionRootContext),
    ui.browseSectionId === null,
    (): void => {
      setFilter(initialFilter);
      if (!routed) setQuery('');
      // The status filter belongs to the tab being reset (CAN-4838).
      setInstalledStatusFilter(null);
    },
  );
  useCustomizeAlsoShowLanding(initialFilter);
  const callbackNotice = useMcpCallbackNotice(accountMcpEnabled);
  const page: MarketplacePageContext = {
    viewerId,
    viewerContextKey,
    pipelinesHome,
    ui,
    catalog,
    accountMcpEnabled,
    sharedAgentsEnabled,
    marketplaceSourcesEnabled,
    callbackNotice,
    listed: pipelinesHome || accountMcpEnabled || catalog !== null,
  };
  return (
    <MarketplaceUiProvider value={ui}>
      {remoteControlEntitled ? (
        <EntitledRemoteControlPluginsPage page={page} />
      ) : (
        <UnentitledRemoteControlPluginsPage page={page} />
      )}
    </MarketplaceUiProvider>
  );
}

/** The page's title, search and tabs, outside its data regions. */
function MarketplacePageHeader({
  page,
  status,
  notices,
}: {
  readonly page: MarketplacePageContext;
  readonly status?: ReactNode;
  readonly notices?: ReactNode;
}): JSX.Element | null {
  const { ui, catalog, sharedAgentsEnabled, accountMcpEnabled } = page;
  // The same availability the lists compute, from what the page already has.
  const publicAgents = catalog?.publicAgentsAvailable ?? false;
  // Server flag and account (route props) plus the client capability.
  const sourcesAvailable =
    useMarketplaceSourcesAccess().client !== null &&
    page.marketplaceSourcesEnabled;
  // New Customize (CAN-6809) shows its own tabs, with Agents only where
  // agents are listed; Collections stays reachable through Only collections.
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const tabs = useMemo(
    () =>
      discoveryEnabled
        ? customizeHeaderTabs(
            publicAgents || (sharedAgentsEnabled && !ui.agentsUnavailable),
            ui.filter,
          )
        : marketplaceTypeTabs({
            agents:
              publicAgents || (sharedAgentsEnabled && !ui.agentsUnavailable),
            projectTemplates: true,
            sources: sourcesAvailable,
          }),
    [
      discoveryEnabled,
      publicAgents,
      sharedAgentsEnabled,
      sourcesAvailable,
      ui.agentsUnavailable,
      ui.filter,
    ],
  );
  if (page.pipelinesHome)
    return (
      <RemoteControlPipelinesHeader ui={ui} status={status} notices={notices} />
    );
  // An open category page replaces the header, as it does inline.
  if (ui.browseSectionId !== null) return null;
  return (
    <MarketplaceHeader
      ui={ui}
      tabs={tabs}
      activeFilter={
        tabs.some((tab) => tab.id === ui.filter) ? ui.filter : 'all'
      }
      canAddCustomServer={accountMcpEnabled}
      marketplaceSourceAddEnabled={page.marketplaceSourcesEnabled}
      marketplacesViewAvailable={sourcesAvailable}
      status={status}
      notices={notices}
    />
  );
}

/** Page-level notices, laid out as the marketplace lays out its own. */
function MarketplaceNotices({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div
      className="flex flex-col gap-2"
      data-testid="plugins-marketplace-notices"
    >
      {children}
    </div>
  );
}

/**
 * The lists' placeholder while the first-screen reads arrive. New Customize
 * shows the spinner its list shows until the first load settles, at the
 * list's offset, so a cold load never flashes the old skeleton first. The
 * Pipelines home, and Customize with the flag off, keep the list skeleton.
 */
function MarketplaceListsFallback({
  page,
}: {
  readonly page: MarketplacePageContext;
}): JSX.Element {
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  return discoveryEnabled && !page.pipelinesHome ? (
    <div className="pt-4">
      <CustomizeFirstLoadSpinner />
    </div>
  ) : (
    <PluginsDiscoveryListLoading />
  );
}

function UnentitledRemoteControlPluginsPage({
  page,
}: {
  readonly page: MarketplacePageContext;
}): JSX.Element {
  // Without Remote Control there is no desktop to browse, but the account's
  // own MCP servers still are; the plan prompt moves above that list.
  if (!page.listed)
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  return (
    <RemoteControlPluginsMain>
      <MarketplacePageHeader
        page={page}
        notices={
          <MarketplaceNotices>
            <RemoteControlPluginsConnectBanner remoteControlEntitled={false} />
            {page.callbackNotice}
          </MarketplaceNotices>
        }
      />
      <FirstScreenRegion fallback={<MarketplaceListsFallback page={page} />}>
        <MarketplaceLists page={page} chrome="outside" />
      </FirstScreenRegion>
    </RemoteControlPluginsMain>
  );
}

/** The marketplace's lists, with the cloud catalog read inside their region. */
function MarketplaceLists({
  page,
  chrome,
  notice,
  ...props
}: {
  readonly page: MarketplacePageContext;
  readonly chrome: 'inline' | 'outside';
  readonly notice?: ReactNode;
  readonly inventory?: SyncedDesktopInventory | null;
  readonly inventoryRelayMatch?: CurrentInventoryRelayMatch | null;
  readonly syncControls?: MarketplaceSyncControls;
  readonly installedInventory?: CustomizeInventoryState;
  readonly retryInventory?: () => void;
}): JSX.Element {
  const cloudMcp = useMarketplaceCloudMcp(page.accountMcpEnabled);
  return (
    <UnifiedMarketplace
      {...props}
      key={MARKETPLACE_KEY}
      catalog={page.catalog}
      initialFilter={page.ui.filter}
      pipelinesHome={page.pipelinesHome}
      cloudMcp={cloudMcp}
      sharedAgentsEnabled={page.sharedAgentsEnabled}
      viewerId={page.viewerId}
      viewerContextKey={page.viewerContextKey}
      chrome={chrome}
      notice={chrome === 'inline' ? notice : undefined}
    />
  );
}

/**
 * Where the desktop's inventory comes from: the synced inventory, since no
 * desktop is paired with this browser (CAN-5986).
 */
type MarketplaceMode =
  | {
      readonly kind: 'synced';
      readonly inventory: SyncedDesktopInventory;
      readonly degraded: boolean;
    }
  /** The cloud lists alone, under `banner`. */
  | { readonly kind: 'cloud-only'; readonly banner: ReactNode }
  /** No marketplace: `screen` in its place. */
  | { readonly kind: 'screen'; readonly screen: ReactNode };

interface MarketplaceDesktop {
  readonly synced: SyncedDesktopInventoryValue;
  readonly syncControls: MarketplaceSyncControls;
}

function marketplaceMode(
  page: MarketplacePageContext,
  { synced }: MarketplaceDesktop,
): MarketplaceMode {
  const syncedInventory =
    synced.phase.kind === 'ready' && synced.phase.inventory.device !== null
      ? synced.phase.inventory
      : null;
  if (syncedInventory)
    // Synced mode (CAN-2830): the cloud store answers.
    return {
      kind: 'synced',
      inventory: syncedInventory,
      degraded: synced.phase.kind === 'ready' && synced.phase.degraded,
    };
  // A listed marketplace keeps its cloud lists under whatever the desktop's
  // state is; otherwise that state is the page.
  const either = (
    status: ReactNode,
    screen: ReactNode = status,
  ): MarketplaceMode =>
    page.listed
      ? { kind: 'cloud-only', banner: status }
      : { kind: 'screen', screen };
  if (synced.phase.kind === 'loading')
    return either(
      // A listed page renders its lists right away; the banner slot above
      // the search stays empty instead of a tall lone spinner (CAN-4261).
      null,
      <div
        className="flex justify-center py-16"
        data-testid="remote-control-plugins-loading"
      >
        <RemoteControlLoadingSpinner testId="remote-control-plugins-spinner" />
      </div>,
    );
  return either(
    <RemoteControlPluginsConnectBanner remoteControlEntitled />,
    <RemoteControlPluginsConnectPrompt remoteControlEntitled />,
  );
}

/** The desktop's state as the data regions see it (see the inventory hook). */
function useRegionDesktop(desktop: MarketplaceDesktop): MarketplaceDesktop {
  const synced = useSyncedDesktopInventoryInRegion(desktop.synced);
  return synced === desktop.synced
    ? desktop
    : {
        ...desktop,
        synced,
        syncControls: { ...desktop.syncControls, refreshing: false },
      };
}

/** The lists, or the screen that replaces them: a data region. */
function MarketplaceModeBody({
  page,
  desktop: outerDesktop,
  chrome,
}: {
  readonly page: MarketplacePageContext;
  readonly desktop: MarketplaceDesktop;
  readonly chrome: 'inline' | 'outside';
}): JSX.Element {
  const desktop = useRegionDesktop(outerDesktop);
  const mode = marketplaceMode(page, desktop);
  switch (mode.kind) {
    case 'synced': {
      // The listed layout shows the paused notice above the search
      // (`MarketplaceModeNotices`); only the inline layout carries it here,
      // so each layout shows it exactly once (CAN-7262).
      const pause =
        chrome === 'inline' ? syncedInventoryPause(mode.inventory) : null;
      return (
        <MarketplaceLists
          page={page}
          chrome={chrome}
          inventory={mode.inventory}
          inventoryRelayMatch={desktop.synced.relayMatch}
          syncControls={{ ...desktop.syncControls, degraded: mode.degraded }}
          notice={
            pause ? (
              <>
                <SyncedInventoryPausedNotice deviceName={pause.deviceName} />
                {page.callbackNotice}
              </>
            ) : (
              page.callbackNotice
            )
          }
        />
      );
    }
    case 'cloud-only':
      return (
        <MarketplaceLists
          page={page}
          chrome={chrome}
          installedInventory={
            desktop.synced.phase.kind === 'loading' ? 'loading' : 'unavailable'
          }
          retryInventory={() => {
            desktop.synced.refresh();
          }}
          notice={
            <>
              {mode.banner}
              {page.callbackNotice}
            </>
          }
        />
      );
    case 'screen':
      return <>{mode.screen}</>;
  }
}

/** When the synced inventory was read: a data region under the title. */
function MarketplaceModeStatus({
  page,
  desktop: outerDesktop,
}: {
  readonly page: MarketplacePageContext;
  readonly desktop: MarketplaceDesktop;
}): JSX.Element | null {
  const desktop = useRegionDesktop(outerDesktop);
  const mode = marketplaceMode(page, desktop);
  return mode.kind === 'synced' ? (
    <MarketplaceInventoryStatus
      inventory={mode.inventory}
      syncControls={{ ...desktop.syncControls, degraded: mode.degraded }}
    />
  ) : null;
}

/** Reserve the common Connect notice's intrinsic height only while reads wait. */
function MarketplacePendingConnection(): JSX.Element {
  return (
    <div
      data-testid="plugins-pending-connection-notice"
      className="invisible"
      aria-hidden="true"
      inert
    >
      <RemoteControlPluginsConnectBanner remoteControlEntitled />
    </div>
  );
}

/** The desktop's state above the search: a data region. */
function MarketplaceModeNotices({
  page,
  desktop: outerDesktop,
}: {
  readonly page: MarketplacePageContext;
  readonly desktop: MarketplaceDesktop;
}): JSX.Element | null {
  const desktop = useRegionDesktop(outerDesktop);
  const mode = marketplaceMode(page, desktop);
  const banner =
    mode.kind === 'cloud-only' && desktop.synced.phase.kind === 'loading' ? (
      <MarketplacePendingConnection />
    ) : mode.kind === 'cloud-only' ? (
      mode.banner
    ) : null;
  const pause =
    mode.kind === 'synced' ? syncedInventoryPause(mode.inventory) : null;
  const pausedNotice = pause ? (
    <SyncedInventoryPausedNotice deviceName={pause.deviceName} />
  ) : null;
  return banner !== null ||
    pausedNotice !== null ||
    page.callbackNotice !== null ? (
    <MarketplaceNotices>
      {banner}
      {pausedNotice}
      {page.callbackNotice}
    </MarketplaceNotices>
  ) : null;
}

function RemoteControlPluginsMain({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <main
      className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
      data-testid="remote-control-plugins-page"
    >
      {/* The lists' first-screen spinner hands over to the list's own. */}
      <CustomizeFirstLoadContinuity>{children}</CustomizeFirstLoadContinuity>
    </main>
  );
}

function EntitledRemoteControlPluginsPage({
  page,
}: {
  readonly page: MarketplacePageContext;
}): JSX.Element {
  // The page itself is gated on Remote Control availability and this branch
  // on entitlement, the inventory read's own gate (CAN-6037). With no desktop
  // paired with this browser, Refresh re-reads the store (CAN-2830). With a
  // computer selected, its rows are the ones live changes act on (CAN-7442),
  // never another computer's.
  const { deviceId, connection, generation } = useMarketplaceComputer();
  const synced = useSyncedDesktopInventory({
    relayDeviceId: deviceId,
    relayGeneration: connection === 'live' ? generation : undefined,
  });
  const { refresh } = synced;
  const refreshFromDesktop = useCallback((): void => {
    refresh();
  }, [refresh]);
  const desktop: MarketplaceDesktop = {
    synced,
    syncControls: {
      refresh: refreshFromDesktop,
      refreshing: synced.refreshing,
      degraded: synced.phase.kind === 'ready' && synced.phase.degraded,
    },
  };
  if (!page.listed)
    // Without a listing of its own, the page may be one of the desktop's
    // screens instead of a marketplace, so all of it waits for the reads.
    return (
      <RemoteControlPluginsMain>
        <FirstScreenRegion
          fallback={
            <div
              className="flex justify-center py-16"
              data-testid="remote-control-plugins-loading"
            >
              <RemoteControlLoadingSpinner testId="remote-control-plugins-spinner" />
            </div>
          }
        >
          <MarketplaceModeBody page={page} desktop={desktop} chrome="inline" />
        </FirstScreenRegion>
      </RemoteControlPluginsMain>
    );
  return (
    <RemoteControlPluginsMain>
      <MarketplacePageHeader
        page={page}
        status={
          <FirstScreenRegion fallback={null}>
            <MarketplaceModeStatus page={page} desktop={desktop} />
          </FirstScreenRegion>
        }
        notices={
          <FirstScreenRegion
            fallback={
              <MarketplaceNotices>
                <MarketplacePendingConnection />
              </MarketplaceNotices>
            }
          >
            <MarketplaceModeNotices page={page} desktop={desktop} />
          </FirstScreenRegion>
        }
      />
      <FirstScreenRegion fallback={<MarketplaceListsFallback page={page} />}>
        <MarketplaceModeBody page={page} desktop={desktop} chrome="outside" />
      </FirstScreenRegion>
    </RemoteControlPluginsMain>
  );
}
