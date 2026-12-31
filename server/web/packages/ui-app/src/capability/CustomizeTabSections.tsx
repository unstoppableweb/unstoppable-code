import { recordedErrorOf } from '@canopy/ui-shared';
import type { McpNeedsYouHost } from './mcp-needs-you-host';
import { RecommendedConnectorsSection } from './RecommendedConnectorsSection';
import type { RecommendedConnectorEntryFor } from './RecommendedConnectorTile';
export type { McpNeedsYouHost } from './mcp-needs-you-host';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { MARKETPLACE_SHARE_BLOCKED_REASONS } from '@canopy/protocol/sharing';
import {
  isMcpNoConfigTestError,
  MCP_MANAGEMENT_REASONS,
} from '@canopy/ui-shared/lib/mcp-card-display';
import {
  type ComponentType,
  type JSX,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  InstalledItemStatus,
  InstalledItemUninstallTarget,
} from '@canopy/protocol/installed-items';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { isFeatureSurfaceAvailable } from '@canopy/app-core/gating';
import {
  Stack,
  CustomizeInstalledList,
  CustomizeInstalledRow,
  type CustomizeInstalledRowProps,
  CustomizeInstalledUnavailable,
  CustomizeSection,
  Tooltip,
  InstalledItemStatusControl,
  InstalledItemStatusPicker,
  Button,
  CenteredLoadingSpinner,
  Count,
  DelayedLoadingPlaceholder,
  InstalledItemStatusUnavailable,
  McpRowHealth,
  McpRowCheckFeedback,
  McpSignInPendingActions,
  McpSignInPendingLine,
  McpSignInPendingStatus,
  Notice,
  NoticeButton,
  PluginsDiscoveryList,
  MarketplaceInstallButton,
  marketplaceListingMenuItems,
  marketplaceShareMenuItems,
  PluginsDiscoveryListLoading,
  SearchEmptyState,
  UninstallConfirmDialog,
  InstalledItemRemovalScope,
  type CustomizeRowMenuItem,
  type CustomizeRowSplitAction,
  type CustomizeRowFailure,
  CustomizeRowSignInStatus,
  type CustomizeRowSignIn,
  type CustomizeRowUpdate,
  type PluginsEntryStatusBinding,
  type McpServerLogoProps,
  EmptyStateRow,
} from '@canopy/ui-shared/components';
import { DownloadIcon } from '@canopy/ui-shared/icons';
import { displayVersion } from '@canopy/ui-shared/lib/display-version';
import type { HostAction } from '@canopy/ui-shared/lib/host-action';
import {
  mcpHasMultipleTargets,
  formatMcpResultAge,
  mcpRowHasDeviceServer,
  mcpRowHealthModel,
} from '@canopy/ui-shared/lib/mcp-row-health';
import {
  CUSTOM_SKILL_EDIT_UNAVAILABLE_REASON,
  INSTALLED_ITEM_STATUS_DESCRIPTION_LINE,
  captureMcpDeleteCleanupReporter,
  createdByViewer,
  formatDateOrEmpty,
  bundledSkillStatusReason,
  copiesNotRemovedMessage,
  entryRemovalPlan,
  installedItemTargetKey,
  type InstalledItemRemovalPlan,
  type InstalledItemSnapshotState,
  isBundledSkill,
  isPluginServerResult,
  installedStatusFilterEmptyText,
  type InstalledStatusFilterValue,
  mcpEntryPluginLink,
  pipelineFiltersActive,
  removalBusyLabel,
  removalConfirmTitle,
  removalFallbackError,
  removalMenuLabel,
  removalVerb,
  updateMenuLabel,
  type MarketplaceEntryShareStates,
  type MarketplaceCatalogTabId,
  type PipelineFilterValues,
  type PluginsDiscoverySection,
  type PluginsDiscoverySectionId,
  type UnifiedPluginEntry,
  type InstalledEntryStatusState,
  customizeDiscoveryFilterCount,
  customizeDiscoveryFiltersForTab,
  customizeDiscoverySourceOptions,
  customizeEntryMatchesPicks,
  customizePicksCount,
  NO_CUSTOMIZE_PICKS,
  customizeHarnessesInUse,
  type CustomizeDiscoveryFilters,
  type CustomizeDefaultHarness,
  DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS,
  LOADING_PLACEHOLDER_DELAY_MS,
  SLOW_LOAD_NOTE_DELAY_MS,
} from '@canopy/ui-shared/lib';
import {
  useCustomizeDiscoveryEnabled,
  useCustomizeDiscoveryFilters,
  useCustomizeMode,
  useCustomizeSharedWithMe,
  usePublishCustomizeDiscoverySourceOptions,
  usePublishCustomizeSharedWithMe,
} from './CustomizeDiscoveryProvider';
import {
  buildCustomizeTabModel,
  customizeEntryHasAnyStatus,
  entryHasUpdate,
  customizeTabHasInstalledStatuses,
  effectiveInstalledStatusFilter,
  extendInstalledStatusSnapshot,
  NO_INSTALLED_STATUS_MEMBERS,
  statusEntryIdOf,
  type CustomizeBrowseGroup,
  type CustomizeInventoryState,
  type CustomizeSectionId,
  type CustomizeSectionModel,
  type CustomizeUpdateKind,
  type InstalledStatusMembership,
  type InstalledStatusSnapshot,
} from './customizeSections';
import { WORKFLOW_ROW_MENU_LABELS } from '../workflows/workflow-library-model';
import {
  customizeWorkflowAvailability,
  type CustomizeWorkflowActions,
} from './customizeWorkflowActions';
import { CustomizeWorkflowRowControls } from './CustomizeWorkflowRowControls';
import {
  customizeListRowAction,
  type customizeRowAction,
} from './customizeRowAction';
import { bundledServerStandsBehindPlugin } from './unifiedPluginEntries';
import { useCustomizeResultsTelemetry } from './customizeTelemetry';

export interface CustomizeUpdateFailure {
  readonly entry: UnifiedPluginEntry;
  readonly error: unknown;
}

export interface CustomizeInstalledUnavailableCopy {
  readonly title: string;
  readonly body: string;
  readonly action?: ReactNode;
}

export interface CustomizeMcpRowActions {
  readonly test: (entry: UnifiedPluginEntry) =>
    | { readonly available: false; readonly reason: string }
    | {
        readonly available: true;
        readonly target: McpTestTarget;
        readonly run: () => Promise<void>;
        readonly refresh?: () => Promise<void>;
      }
    | {
        readonly available: true;
        readonly target: undefined;
        readonly run: () => Promise<'opened'>;
        readonly refresh?: undefined;
      };
  readonly connect: (
    entry: UnifiedPluginEntry,
  ) => HostAction<
    (onProbeStarted: () => void) => void | Promise<void | McpConnectCancelled>
  >;
  readonly pending?: (
    entry: UnifiedPluginEntry,
  ) =>
    | { readonly authorizationUrl?: string; readonly onCancel: () => void }
    | undefined;
  readonly edit: (entry: UnifiedPluginEntry) => HostAction<() => void>;
  readonly reconnectsInDetails?: (entry: UnifiedPluginEntry) => boolean;
  readonly removesDeviceServer?: (entry: UnifiedPluginEntry) => boolean;
  readonly formatTimestamp?: (iso: string) => string;
  readonly onError?: (message: string) => void;
}

interface McpRowPresentation {
  readonly connectLabel: string;
  readonly connectReason?: string;
  readonly node: ReactNode;
  readonly inlineAction?: ReactNode;
  readonly signIn?: {
    readonly busy: boolean;
    readonly run: () => void;
  };
  readonly connectRun?: () => void;
  readonly cancelSignIn?: () => void;
  readonly unreachable?: CustomizeRowFailure;
}

export type McpConnectCancelled = 'cancelled';

const MCP_RESULT_TICK_MS = 30_000;

export interface McpTestTarget {
  readonly serverId: string;
  readonly configId: string | undefined;
  readonly revision: string;
}

type McpUserTest = { readonly target: McpTestTarget } & (
  | {
      readonly phase: 'checking';
      readonly viaRetry: boolean;
    }
  | {
      readonly phase: 'done';
      readonly at: number;
      readonly result: 'connected' | 'failed';
      readonly needsConfig?: true;
    }
);

function KeptResultBesideSignIn({
  entryId,
  signIn,
  children,
}: {
  readonly entryId: string;
  readonly signIn: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  const clips = signIn !== null && children !== null;
  return (
    <>
      <span
        data-testid={clips ? `customize-row-kept-result-${entryId}` : undefined}
        className={clips ? 'flex min-w-0 overflow-hidden' : 'contents'}
      >
        {children}
      </span>
      {signIn}
    </>
  );
}

function sameMcpTestTarget(left: McpTestTarget, right: McpTestTarget): boolean {
  return (
    left.serverId === right.serverId &&
    left.configId === right.configId &&
    left.revision === right.revision
  );
}

type McpRowActionOutcome = 'completed' | 'failed' | 'already-running';

const SETTLE_DEADLINE_MS = 15_000;

const MCP_ROW_ACTION_FAILED = "Couldn't finish that. Try again.";

export interface CustomizeTabSectionsProps {
  readonly mcpNeedsYou?: McpNeedsYouHost;
  readonly brandName?: string;
  readonly tab: MarketplaceCatalogTabId;
  readonly entries: readonly UnifiedPluginEntry[];
  readonly query: string;
  readonly searchMatchedEntryIds?: readonly string[];
  readonly installedInventory: CustomizeInventoryState;
  readonly loading?: boolean;
  readonly ownershipAvailable?: boolean;
  readonly supportedUpdateKinds?: readonly CustomizeUpdateKind[];
  readonly pipelineFilters?: PipelineFilterValues;
  readonly pipelineCategory?: string | null;
  readonly suggestedNames?: readonly string[];
  readonly agentsAvailable?: boolean;
  readonly projectTemplatesAvailable?: boolean;
  readonly contextKey?: string;
  readonly defaultHarness?: CustomizeDefaultHarness;

  readonly selectedEntryId?: string | null;
  readonly onSelectEntry: (entry: UnifiedPluginEntry) => void;
  readonly hrefForEntry?: (entry: UnifiedPluginEntry) => string | undefined;
  readonly onAddEntry?: (entry: UnifiedPluginEntry) => void;
  readonly onConnectEntry?: (entry: UnifiedPluginEntry) => void;
  readonly onRetryHarnessInstall?: CustomizeInstalledRowProps['onRetryHarnessInstall'];
  readonly onOpenEntryId?: (entryId: string) => void;
  readonly entryShareStates?: MarketplaceEntryShareStates;
  readonly mcpSharedEntryIds?: ReadonlySet<string>;
  readonly entryStatus?: PluginsEntryStatusBinding & {
    readonly statusRetry?: { readonly refresh?: () => void };
    readonly removalOutcome?: {
      readonly scopeFor: (target: InstalledItemUninstallTarget) => object;
      readonly canConfirm: (target: InstalledItemUninstallTarget) => boolean;
    };
    readonly snapshot?: InstalledItemSnapshotState;
    readonly onWarning?: (message: string) => void;
  };
  readonly installedStatusFilter?: InstalledStatusFilterValue;
  readonly installedStatusInventory?: CustomizeInventoryState;
  readonly installedStatusSnapshot?: InstalledStatusSnapshot;
  readonly onInstalledStatusSnapshotChange?: (
    snapshot: InstalledStatusSnapshot,
  ) => void;
  readonly installedExpanded?: boolean;
  readonly onInstalledExpandedChange?: (expanded: boolean) => void;
  readonly onShareEntry?: (entry: UnifiedPluginEntry) => void;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
  readonly onExpandBrowseGroup?: (groupId: string) => void;
  readonly browseActions?: ReactNode;
  readonly installedActions?: ReactNode;
  readonly onCreateCollection?: () => void;
  readonly onEditCollection?: (entry: UnifiedPluginEntry) => void;
  readonly onDuplicateCollection?: (entry: UnifiedPluginEntry) => void;
  readonly collectionUpdateSummaries?: ReadonlyMap<string, string>;
  readonly updateDisabledReason?: (
    entry: UnifiedPluginEntry,
  ) => string | undefined;

  readonly installedUnavailable?: CustomizeInstalledUnavailableCopy;
  readonly onRetryInventory?: () => void;

  readonly onUpdateEntry?: (entry: UnifiedPluginEntry) => Promise<void>;
  readonly onUpdateFailures?: (
    failures: readonly CustomizeUpdateFailure[],
  ) => void;
  readonly onUpdatesSettled?: () => void;

  readonly onEditEntry?: (entry: UnifiedPluginEntry) => void;
  readonly renderStatus?: (entry: UnifiedPluginEntry) => ReactNode;
  readonly renderSharedActions?: (
    entry: UnifiedPluginEntry,
    renderRow: (item: CustomizeRowMenuItem) => ReactNode,
  ) => ReactNode;
  readonly workflowActions?: CustomizeWorkflowActions;
  readonly mcpRowActions?: CustomizeMcpRowActions;

  readonly emptyState?: ReactNode;
  readonly emptyMessage?: string;
  readonly searchEmptyMessage?: string;
  readonly onClearSearch?: () => void;

  readonly focusSection?: CustomizeSectionId | 'recommended' | null;
  readonly focusPending?: boolean;
  readonly onFocusSectionSettled?: () => void;
  readonly installedRowsPending?: boolean;
  readonly afterList?: ReactNode;
}

const TYPE_TAB_SECTION_IDS: Record<
  Exclude<MarketplaceCatalogTabId, 'all'>,
  PluginsDiscoverySectionId
> = {
  plugin: 'marketplace',
  app: 'apps',
  skill: 'skills',
  workflow: 'workflows',
  collection: 'collections',
  agent: 'agents',
  blueprint: 'project-templates',
};

const KNOWN_GROUP_IDS: readonly PluginsDiscoverySectionId[] = [
  'featured',
  'suggested',
  'recommended',
  'curated',
  'apps',
  'marketplace',
  'shared-plugins',
  'skills',
  'workflows',
  'collections',
  'agents',
  'project-templates',
  'plugins-and-mcp',
];

function discoverySectionId(id: string): PluginsDiscoverySectionId {
  const known = KNOWN_GROUP_IDS.find((candidate) => candidate === id);
  if (known) return known;
  return `category-${id.startsWith('category-') ? id.slice(9) : id}`;
}

function groupSection(
  group: CustomizeBrowseGroup,
  showEntryTypes: boolean,
  onExpand: ((groupId: string) => void) | undefined,
): PluginsDiscoverySection {
  const collapsed =
    group.previewLimit !== undefined && onExpand !== undefined
      ? Math.max(0, group.entries.length - group.previewLimit)
      : 0;
  return {
    id: discoverySectionId(group.id),
    title: group.title,
    entries: [...group.entries],
    showEntryTypes,
    ...(group.previewLimit !== undefined && onExpand
      ? { collapsedCount: collapsed, onExpand: () => onExpand(group.id) }
      : {}),
  };
}

interface PendingRemoval {
  readonly entry: UnifiedPluginEntry;
  readonly target: InstalledItemUninstallTarget;
  readonly description?: string;
  readonly scope: string | undefined;
  readonly outcomeScope?: object;
  readonly plan: InstalledItemRemovalPlan;
}

function statusFailureCopy(
  next: InstalledItemStatus,
): Pick<CustomizeRowFailure, 'label' | 'retryLabel'> {
  switch (next) {
    case 'active':
      return { label: "Couldn't turn on", retryLabel: 'Try turning on again' };
    case 'disabled':
      return {
        label: "Couldn't turn off",
        retryLabel: 'Try turning off again',
      };
    case 'available':
      return {
        label: "Couldn't make it available",
        retryLabel: 'Try making it available again',
      };
    default: {
      const unhandled: never = next;
      return unhandled;
    }
  }
}

type StatusOutcome = Parameters<
  NonNullable<Parameters<typeof customizeRowAction>[0]['onStatusOutcome']>
>[0];
type StatusFailure = Extract<StatusOutcome, { ok: false }>;

function rowOwnsStatusFailure(
  entry: UnifiedPluginEntry,
  section: CustomizeSectionId,
  failure: StatusFailure,
): boolean {
  return (
    !isBundledSkill(entry) &&
    !(section === 'browse' && entry.installedVia !== undefined) &&
    (entry.marketplaceListings ?? [entry]).some(
      (listing) =>
        listing.id === failure.listingId &&
        (listing.installedEntryId ?? listing.id) === failure.statusEntryId,
    )
  );
}

function statusFailureAction(
  binding: CustomizeTabSectionsProps['entryStatus'],
  entry: UnifiedPluginEntry,
  section: CustomizeSectionId,
  failure: StatusFailure,
): 'retry' | 'refresh' | null {
  if (binding?.statusRetry === undefined) return 'retry';
  if (!binding.onSetStatus || !rowOwnsStatusFailure(entry, section, failure))
    return null;
  const key = installedItemTargetKey(failure.target);
  if (binding.pendingKeys.has(key)) return null;
  const state = binding.states[failure.statusEntryId];
  if (state?.kind === 'ready')
    return state.item.status !== null &&
      installedItemTargetKey(state.item.target) === key
      ? 'retry'
      : null;
  return state?.kind === 'read-only' && binding.statusRetry.refresh
    ? 'refresh'
    : null;
}

function mcpRemoveDisabledReason(
  entry: UnifiedPluginEntry,
  state: InstalledEntryStatusState | undefined,
  removalAvailable: boolean,
): string | undefined {
  if (
    (entry.connection ?? entry.aggregateConnection)?.provider === true ||
    state?.kind === 'fixed'
  )
    return MCP_MANAGEMENT_REASONS.provider;
  if (state?.kind === 'read-only') return state.reason;
  if (state?.kind === 'ready' && !state.item.removable && state.item.reason)
    return state.item.reason;
  return removalAvailable ? undefined : MCP_MANAGEMENT_REASONS.desktopOnly;
}

const DEFAULT_UNAVAILABLE: CustomizeInstalledUnavailableCopy = {
  title: 'Installed items aren’t available here',
  body: 'Browse is still available. Installed items show up once this device can read them.',
};

interface FirstLoadClock {
  readonly elapsed: () => number;
  readonly hold: () => () => void;
}

function createFirstLoadClock(): FirstLoadClock {
  let startedAt: number | null = null;
  let holders = 0;
  let reset: ReturnType<typeof setTimeout> | undefined;
  return {
    elapsed: () => (startedAt === null ? 0 : Date.now() - startedAt),
    hold: () => {
      clearTimeout(reset);
      startedAt ??= Date.now();
      holders += 1;
      return (): void => {
        holders -= 1;
        if (holders === 0)
          reset = setTimeout(() => {
            startedAt = null;
          }, 0);
      };
    },
  };
}

const FirstLoadClockContext = createContext<FirstLoadClock | null>(null);

export function CustomizeFirstLoadContinuity({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const [clock] = useState(createFirstLoadClock);
  return (
    <FirstLoadClockContext.Provider value={clock}>
      {children}
    </FirstLoadClockContext.Provider>
  );
}

export function CustomizeFirstLoadSpinner(): JSX.Element {
  const clock = useContext(FirstLoadClockContext);
  const [elapsed] = useState(() => clock?.elapsed() ?? 0);
  useEffect(() => clock?.hold(), [clock]);
  return (
    <div data-testid="customize-installed-loading">
      <DelayedLoadingPlaceholder
        delayMs={Math.max(0, LOADING_PLACEHOLDER_DELAY_MS - elapsed)}
        slowNote="Still loading installed items…"
        slowAfterMs={Math.max(0, SLOW_LOAD_NOTE_DELAY_MS - elapsed)}
      >
        <CenteredLoadingSpinner spacing="section" />
      </DelayedLoadingPlaceholder>
    </div>
  );
}

function CustomizeStillLoading(): JSX.Element {
  return (
    <p
      data-testid="customize-sections-pending"
      aria-live="polite"
      className="py-10 text-center text-s fg-secondary"
    >
      Still loading installed items…
    </p>
  );
}

interface CustomizeFirstLoadHold {
  readonly readsPending: boolean;
  readonly deadlinePassed: boolean;
  readonly holdForSettle: boolean;
}

function useCustomizeFirstLoadHold({
  tab,
  loading = false,
  installedInventory,
  installedStatusInventory,
  focusPending = false,
  installedRowsPending = false,
}: CustomizeTabSectionsProps): CustomizeFirstLoadHold {
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const inventoryLoading =
    loading || installedInventory === 'loading' || focusPending;
  const [inventoryLoaded, setInventoryLoaded] = useState(false);
  if (!inventoryLoading && !inventoryLoaded) setInventoryLoaded(true);
  const statusLoading = installedStatusInventory === 'loading';
  const [statusLoaded, setStatusLoaded] = useState(false);
  if (!statusLoading && !statusLoaded) setStatusLoaded(true);
  const readsPending =
    discoveryEnabled &&
    ((inventoryLoading && !inventoryLoaded) ||
      (customizeTabHasInstalledStatuses(tab) &&
        statusLoading &&
        !statusLoaded) ||
      installedRowsPending);
  const [deadlineArmed, setDeadlineArmed] = useState(false);
  const [deadlinePassed, setDeadlinePassed] = useState(false);
  const holdForSettle = readsPending && !deadlinePassed;
  if (holdForSettle && !deadlineArmed) setDeadlineArmed(true);
  useEffect(() => {
    if (!deadlineArmed) return undefined;
    const timer = setTimeout(() => setDeadlinePassed(true), SETTLE_DEADLINE_MS);
    return (): void => clearTimeout(timer);
  }, [deadlineArmed]);
  return { readsPending, deadlinePassed, holdForSettle };
}

export function CustomizeTabSections({
  afterList,
  ...props
}: CustomizeTabSectionsProps): JSX.Element {
  const hold = useCustomizeFirstLoadHold(props);
  return (
    <>
      <CustomizeTabSectionsBody {...props} hold={hold} />
      {hold.holdForSettle ? null : afterList}
    </>
  );
}

function PresenceFlag({
  onShownChange,
}: {
  readonly onShownChange: (shown: boolean) => void;
}): null {
  useEffect(() => {
    onShownChange(true);
    return (): void => onShownChange(false);
  }, [onShownChange]);
  return null;
}

function CustomizeTabSectionsBody(
  props: CustomizeTabSectionsProps & { readonly hold: CustomizeFirstLoadHold },
): JSX.Element {
  const {
    tab,
    brandName,
    entries,
    query,
    searchMatchedEntryIds,
    installedInventory,
    loading = false,
    ownershipAvailable,
    supportedUpdateKinds,
    pipelineFilters,
    pipelineCategory,
    suggestedNames,
    agentsAvailable,
    projectTemplatesAvailable,
    contextKey = '',
    defaultHarness,
    selectedEntryId = null,
    onSelectEntry,
    hrefForEntry,
    onAddEntry,
    onConnectEntry,
    onRetryHarnessInstall,
    onOpenEntryId,
    entryShareStates,
    mcpSharedEntryIds,
    entryStatus,
    installedStatusFilter,
    installedStatusInventory,
    installedStatusSnapshot,
    onInstalledStatusSnapshotChange,
    installedExpanded: controlledInstalledExpanded,
    onInstalledExpandedChange,
    onShareEntry,
    McpServerLogoComponent,
    onExpandBrowseGroup,
    browseActions: hostBrowseActions,
    installedActions,
    onCreateCollection,
    onEditCollection,
    onDuplicateCollection,
    collectionUpdateSummaries,
    updateDisabledReason,
    installedUnavailable = DEFAULT_UNAVAILABLE,
    onRetryInventory,
    onUpdateEntry,
    onUpdateFailures,
    onUpdatesSettled,
    onEditEntry,
    renderStatus,
    renderSharedActions,
    workflowActions,
    mcpRowActions,
    emptyState,
    emptyMessage = 'Nothing here yet.',
    searchEmptyMessage = 'Nothing matches your search.',
    onClearSearch,
    focusSection,
    focusPending = false,
    onFocusSectionSettled,
    hold: { readsPending, deadlinePassed, holdForSettle },
  } = props;
  const searchActive = query.trim() !== '';
  const capabilities = useOptionalCanopyClient()?.capabilities;
  const canEditCustomSkill =
    capabilities !== undefined &&
    isFeatureSurfaceAvailable(capabilities, 'custom-skill-edit') &&
    onEditEntry !== undefined;
  const expansionScope = `${tab}|${contextKey}|${searchActive ? 'search' : 'browse'}`;
  const [expansion, setExpansion] = useState({
    scope: expansionScope,
    expanded: false,
  });
  if (expansion.scope !== expansionScope) {
    setExpansion({ scope: expansionScope, expanded: false });
  }
  const { mode, setMode, picks, setPicks, setInstalledCount } =
    useCustomizeMode();
  const modal = tab !== 'workflow';
  useEffect(() => {
    if (focusSection === 'recommended' || focusSection === 'installed')
      setMode(focusSection);
  }, [focusSection, setMode]);
  const installedExpanded =
    modal ||
    focusSection === 'installed' ||
    controlledInstalledExpanded === true ||
    (expansion.scope === expansionScope && expansion.expanded);

  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const browseActions = discoveryEnabled ? undefined : hostBrowseActions;
  const { filters: currentDiscoveryFilters, setFilters: setDiscoveryFilters } =
    useCustomizeDiscoveryFilters();
  const discoveryFilters = useMemo(
    (): CustomizeDiscoveryFilters | undefined =>
      modal
        ? {
            ...currentDiscoveryFilters,
            status: mode === 'available' ? 'available' : 'installed',
          }
        : currentDiscoveryFilters,
    [modal, mode, currentDiscoveryFilters],
  );
  usePublishCustomizeDiscoverySourceOptions(
    useMemo(
      () =>
        discoveryEnabled ? customizeDiscoverySourceOptions(entries) : null,
      [discoveryEnabled, entries],
    ),
  );
  const { active: sharedWithMeActive, setActive: setSharedWithMeActive } =
    useCustomizeSharedWithMe();
  const sharedWithMeOnly = discoveryEnabled && sharedWithMeActive;
  usePublishCustomizeSharedWithMe(
    useMemo(
      () =>
        discoveryEnabled
          ? entries.filter(
              (entry) =>
                (entry.kind !== 'agent' || agentsAvailable === true) &&
                (entry.kind !== 'blueprint' ||
                  projectTemplatesAvailable === true),
            )
          : null,
      [discoveryEnabled, entries, agentsAvailable, projectTemplatesAvailable],
    ),
    contextKey,
  );
  const effectiveStatusFilter = effectiveInstalledStatusFilter(
    tab,
    installedStatusFilter,
    supportedUpdateKinds,
  );
  const statusFilter =
    discoveryEnabled && effectiveStatusFilter === 'update-available'
      ? undefined
      : effectiveStatusFilter;
  const [appliedFilter, setAppliedFilter] = useState(statusFilter);
  if (appliedFilter !== statusFilter) {
    setAppliedFilter(statusFilter);
    if (statusFilter !== undefined)
      setExpansion({ scope: expansionScope, expanded: true });
  }
  const notifiedFilterRef = useRef(statusFilter);
  useEffect(() => {
    const previous = notifiedFilterRef.current;
    notifiedFilterRef.current = statusFilter;
    if (previous !== statusFilter && statusFilter !== undefined)
      onInstalledExpandedChange?.(true);
  }, [statusFilter, onInstalledExpandedChange]);
  const snapshotScope = `${tab}|${statusFilter ?? ''}`;
  const snapshotKey = `${tab}|${contextKey}|${statusFilter ?? ''}`;
  const [localSnapshot, setLocalSnapshot] = useState<InstalledStatusSnapshot>({
    key: snapshotKey,
    scope: snapshotScope,
    members: NO_INSTALLED_STATUS_MEMBERS,
  });
  const snapshot = installedStatusSnapshot ?? localSnapshot;
  const baseMembers: InstalledStatusMembership =
    snapshot.key === snapshotKey
      ? snapshot.members
      : NO_INSTALLED_STATUS_MEMBERS;
  const statusMembers = statusFilter
    ? extendInstalledStatusSnapshot(
        baseMembers,
        statusFilter,
        entries,
        entryStatus?.states,
        supportedUpdateKinds,
      )
    : baseMembers;
  const snapshotChanged =
    snapshot.key !== snapshotKey || statusMembers !== snapshot.members;
  if (installedStatusSnapshot === undefined && snapshotChanged)
    setLocalSnapshot({
      key: snapshotKey,
      scope: snapshotScope,
      members: statusMembers,
    });
  const reportSnapshot = snapshotChanged;
  useEffect(() => {
    if (installedStatusSnapshot !== undefined && reportSnapshot)
      onInstalledStatusSnapshotChange?.({
        key: snapshotKey,
        scope: snapshotScope,
        members: statusMembers,
      });
  }, [
    installedStatusSnapshot,
    reportSnapshot,
    snapshotKey,
    snapshotScope,
    statusMembers,
    onInstalledStatusSnapshotChange,
  ]);

  const builtModel = useMemo(
    () =>
      buildCustomizeTabModel({
        tab,
        entries,
        query,
        searchMatchedEntryIds,
        installedInventory:
          statusFilter !== undefined &&
          statusFilter !== 'update-available' &&
          installedInventory === 'ready'
            ? (installedStatusInventory ?? 'unavailable')
            : installedInventory,
        ownershipAvailable,
        supportedUpdateKinds,
        pipelineFilters,
        pipelineCategory,
        installedExpanded,
        keepInstalledVisible: installedExpanded,
        installedStatusFilter: statusFilter,
        installedStatusStates: entryStatus?.states,
        installedStatusSnapshot: statusMembers,
        suggestedNames,
        agentsAvailable,
        projectTemplatesAvailable,
        mcpSharedEntryIds,
        ...(discoveryFilters ? { discoveryFilters } : {}),
        ...(sharedWithMeOnly ? { sharedWithMeOnly } : {}),
        ...(defaultHarness ? { defaultHarness } : {}),
      }),
    [
      defaultHarness,
      discoveryFilters,
      sharedWithMeOnly,
      tab,
      entries,
      query,
      searchMatchedEntryIds,
      installedInventory,
      ownershipAvailable,
      supportedUpdateKinds,
      pipelineFilters,
      pipelineCategory,
      installedExpanded,
      statusFilter,
      installedStatusInventory,
      entryStatus?.states,
      statusMembers,
      suggestedNames,
      agentsAvailable,
      projectTemplatesAvailable,
      mcpSharedEntryIds,
    ],
  );
  const installedTotal = useMemo(
    () =>
      installedInventory === 'ready'
        ? (buildCustomizeTabModel({
            tab: 'all',
            entries,
            installedInventory,
            installedStatusStates: entryStatus?.states,
            agentsAvailable,
            projectTemplatesAvailable,
            installedExpanded: true,
            discoveryFilters: {
              ...DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS,
              status: 'installed',
            },
            ...(defaultHarness ? { defaultHarness } : {}),
          }).sections.find((section) => section.id === 'installed')?.count ?? 0)
        : undefined,
    [
      entries,
      installedInventory,
      entryStatus?.states,
      agentsAvailable,
      projectTemplatesAvailable,
      defaultHarness,
    ],
  );
  const countSettled = useRef(false);
  useEffect(() => {
    if (installedTotal === undefined) return;
    if (!countSettled.current && readsPending && !deadlinePassed) return;
    countSettled.current = true;
    setInstalledCount(installedTotal);
  }, [installedTotal, setInstalledCount, readsPending, deadlinePassed]);
  const harnessesInUse = useMemo(
    () => customizeHarnessesInUse(entries),
    [entries],
  );
  const picked = customizePicksCount(picks) > 0;
  const model = useMemo(() => {
    if (!modal) return builtModel;
    return {
      ...builtModel,
      sections: builtModel.sections.flatMap((section) => {
        const kept = picked
          ? section.entries.filter(
              (entry) =>
                customizeEntryMatchesPicks(entry, picks, brandName) &&
                (picks.statuses.length === 0 ||
                  customizeEntryHasAnyStatus(
                    entry,
                    picks.statuses,
                    entryStatus?.states,
                  )),
            )
          : section.entries;
        if (picked && kept.length === 0) return [];
        return [
          {
            ...section,
            entries: searchActive
              ? kept
              : [...kept].sort((a, b) =>
                  a.name.localeCompare(b.name, undefined, {
                    sensitivity: 'base',
                  }),
                ),
            count: kept.length,
          },
        ];
      }),
    };
  }, [builtModel, modal, picks, picked, searchActive, brandName, entryStatus]);

  const { trackPick } = useCustomizeResultsTelemetry({
    tab,
    query,
    filters: {
      installedStatusFilter: statusFilter,
      pipelineCategory,
      pipelineFilters,
    },
    model,
    loading: loading || readsPending,
    browseGroupsCollapse: onExpandBrowseGroup !== undefined,
  });
  const selectTrackedEntry = useCallback(
    (entry: UnifiedPluginEntry): void => {
      trackPick(entry, 'open');
      onSelectEntry(entry);
    },
    [trackPick, onSelectEntry],
  );
  const addTrackedEntry = useMemo(
    () =>
      onAddEntry
        ? (entry: UnifiedPluginEntry): void => {
            trackPick(entry, 'add');
            onAddEntry(entry);
          }
        : undefined,
    [trackPick, onAddEntry],
  );
  const connectTrackedEntry = useMemo(
    () =>
      onConnectEntry
        ? (entry: UnifiedPluginEntry): void => {
            trackPick(entry, 'connect');
            onConnectEntry(entry);
          }
        : undefined,
    [trackPick, onConnectEntry],
  );

  const statusAuthority = entryStatus?.statusScope ?? entryStatus?.removalScope;
  const statusScope = useMemo(
    () => ({ contextKey, statusAuthority }),
    [contextKey, statusAuthority],
  );
  const [statusFailureState, setStatusFailureState] = useState<{
    scope: typeof statusScope;
    byEntry: ReadonlyMap<string, StatusFailure>;
  }>(() => ({ scope: statusScope, byEntry: new Map() }));
  if (statusFailureState.scope !== statusScope) {
    setStatusFailureState({ scope: statusScope, byEntry: new Map() });
  }
  const statusFailures = statusFailureState.byEntry;
  const committedStatus = useRef<{
    scope: typeof statusScope;
    failures: typeof statusFailures;
    binding: typeof entryStatus;
    sections: typeof model.sections;
    discoveryEnabled: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    committedStatus.current = {
      scope: statusScope,
      failures: statusFailures,
      binding: entryStatus,
      sections: model.sections,
      discoveryEnabled,
    };
    return (): void => {
      committedStatus.current = null;
    };
  }, [
    statusScope,
    statusFailures,
    entryStatus,
    model.sections,
    discoveryEnabled,
  ]);
  const recordStatusOutcome = useCallback(
    (
      entryId: string,
      scope: typeof statusScope,
      outcome: StatusOutcome,
    ): void => {
      if (scope !== committedStatus.current?.scope) return;
      setStatusFailureState((current) => {
        if (
          current.scope !== scope ||
          (outcome.ok && !current.byEntry.has(entryId))
        )
          return current;
        const next = new Map(current.byEntry);
        if (outcome.ok) next.delete(entryId);
        else next.set(entryId, outcome);
        return { scope, byEntry: next };
      });
    },
    [],
  );
  const statusFailureFor = useCallback(
    (
      entry: UnifiedPluginEntry,
      section: CustomizeSectionId,
    ): CustomizeRowFailure | undefined => {
      const failure = statusFailures.get(entry.id);
      if (
        failure === undefined ||
        (entryStatus?.statusRetry !== undefined &&
          !rowOwnsStatusFailure(entry, section, failure))
      )
        return undefined;
      const action = statusFailureAction(entryStatus, entry, section, failure);
      return {
        ...statusFailureCopy(failure.next),
        reason: failure.message,
        tone: 'attention',
        ...(action === null
          ? {}
          : {
              ...(action === 'refresh' ? { retryLabel: 'Refresh status' } : {}),
              retry: (): void => {
                const current = committedStatus.current;
                if (
                  current?.scope !== statusScope ||
                  current.failures.get(entry.id) !== failure
                )
                  return;
                const binding = current.binding;
                if (entryStatus?.statusRetry !== undefined) {
                  if (!binding?.statusRetry || !current.discoveryEnabled)
                    return;
                  const part = current.sections.find(
                    (candidate) => candidate.id === section,
                  );
                  const matches = (row: UnifiedPluginEntry): boolean =>
                    row.id === entry.id &&
                    statusFailureAction(binding, row, section, failure) ===
                      action;
                  const stillOffered = part?.groups
                    ? part.groups.some((group) => group.entries.some(matches))
                    : part?.entries.some(matches);
                  if (!stillOffered) return;
                }
                if (action === 'refresh') {
                  binding?.statusRetry?.refresh?.();
                  return;
                }
                const without = new Map(current.failures);
                without.delete(entry.id);
                committedStatus.current = { ...current, failures: without };
                setStatusFailureState((latest) => {
                  if (
                    latest.scope !== statusScope ||
                    latest.byEntry.get(entry.id) !== failure
                  )
                    return latest;
                  const remaining = new Map(latest.byEntry);
                  remaining.delete(entry.id);
                  return { scope: statusScope, byEntry: remaining };
                });
                failure.retry(
                  binding?.statusRetry ? binding.onSetStatus : undefined,
                );
              },
            }),
      };
    },
    [entryStatus, statusFailures, statusScope],
  );

  const inFlight = useRef(new Set<string>());
  const batchRunningRef = useRef(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [batchRunning, setBatchRunning] = useState(false);
  const [foldedSections, setFoldedSections] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const toggleFoldedSection = (id: string): void =>
    setFoldedSections((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const [removal, setRemoval] = useState<PendingRemoval | null>(null);
  const [removalRecorded, setRemovalRecorded] = useState(false);
  const removalAvailable = entryStatus?.onUninstall !== undefined;
  const removalScope = entryStatus?.removalScope;
  const removalOutcome = entryStatus?.removalOutcome;
  const [submittedRemoval, setSubmittedRemoval] =
    useState<PendingRemoval | null>(null);
  const activeRemoval =
    removal !== null &&
    (removalOutcome === undefined
      ? removal.outcomeScope === undefined &&
        removalAvailable &&
        removal.scope === removalScope
      : removal.outcomeScope === removalOutcome.scopeFor(removal.target) &&
        (removal === submittedRemoval ||
          (removalAvailable && removalOutcome.canConfirm(removal.target))))
      ? removal
      : null;
  const committedRemoval = useRef<{
    pending: PendingRemoval | null;
    binding: CustomizeTabSectionsProps['entryStatus'];
  } | null>(null);
  const tracksRemovalOutcome = removalOutcome !== undefined;
  useLayoutEffect(() => {
    if (!tracksRemovalOutcome) return;
    committedRemoval.current = { pending: activeRemoval, binding: entryStatus };
    return (): void => {
      committedRemoval.current = null;
    };
  }, [activeRemoval, entryStatus, tracksRemovalOutcome]);
  useEffect(() => {
    if (removal !== null && activeRemoval === null) {
      setRemoval(null);
      setSubmittedRemoval(null);
    }
  }, [removal, activeRemoval]);

  const runUpdate = useCallback(
    async (
      entry: UnifiedPluginEntry,
    ): Promise<CustomizeUpdateFailure | null> => {
      if (
        !onUpdateEntry ||
        updateDisabledReason?.(entry) ||
        inFlight.current.has(entry.id)
      )
        return null;
      inFlight.current.add(entry.id);
      setBusyIds(new Set(inFlight.current));
      try {
        await onUpdateEntry(entry);
        return null;
      } catch (error) {
        return { entry, error };
      } finally {
        inFlight.current.delete(entry.id);
        setBusyIds(new Set(inFlight.current));
      }
    },
    [onUpdateEntry, updateDisabledReason],
  );

  const updateOne = useCallback(
    async (entry: UnifiedPluginEntry): Promise<void> => {
      if (batchRunningRef.current || inFlight.current.has(entry.id)) return;
      const failure = await runUpdate(entry);
      if (failure) onUpdateFailures?.([failure]);
      onUpdatesSettled?.();
    },
    [onUpdateFailures, onUpdatesSettled, runUpdate],
  );

  const batchSnapshot = model.batchableUpdates;
  const batchableIds = useMemo(
    () => new Set(model.batchableUpdates.map((entry) => entry.id)),
    [model.batchableUpdates],
  );
  const runBatch = useCallback(
    async (batch: readonly UnifiedPluginEntry[]): Promise<void> => {
      if (
        batchRunningRef.current ||
        inFlight.current.size > 0 ||
        !onUpdateEntry
      )
        return;
      batchRunningRef.current = true;
      setBatchRunning(true);
      const failures: CustomizeUpdateFailure[] = [];
      try {
        for (const entry of batch) {
          if (inFlight.current.has(entry.id)) continue;
          const failure = await runUpdate(entry);
          if (failure) failures.push(failure);
        }
      } finally {
        batchRunningRef.current = false;
        setBatchRunning(false);
      }
      if (failures.length > 0) onUpdateFailures?.(failures);
      onUpdatesSettled?.();
    },
    [onUpdateEntry, onUpdateFailures, onUpdatesSettled, runUpdate],
  );
  const updateAll = useCallback(
    (): Promise<void> => runBatch(batchSnapshot),
    [batchSnapshot, runBatch],
  );

  const workflowInFlight = useRef(new Set<string>());
  const deleteConfirmationShown = useRef(false);
  const setDeleteConfirmationShown = useCallback((shown: boolean): void => {
    deleteConfirmationShown.current = shown;
  }, []);
  const [workflowBusyIds, setWorkflowBusyIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [deleteTarget, setDeleteTarget] = useState<UnifiedPluginEntry | null>(
    null,
  );

  const runWorkflowAction = useCallback(
    async (
      entry: UnifiedPluginEntry,
      action: () => void | Promise<void>,
      failureMessage: string,
    ): Promise<void> => {
      if (workflowInFlight.current.has(entry.id)) return;
      workflowInFlight.current.add(entry.id);
      setWorkflowBusyIds(new Set(workflowInFlight.current));
      try {
        await action();
      } catch {
        workflowActions?.onActionError?.(failureMessage);
      } finally {
        workflowInFlight.current.delete(entry.id);
        setWorkflowBusyIds(new Set(workflowInFlight.current));
      }
    },
    [workflowActions],
  );

  const deleteWorkflow = useCallback(
    async (entry: UnifiedPluginEntry): Promise<string | null> => {
      const onDelete = workflowActions?.onDelete;
      if (!onDelete) return null;
      workflowInFlight.current.add(entry.id);
      setWorkflowBusyIds(new Set(workflowInFlight.current));
      try {
        return await onDelete(
          entry,
          (): boolean => deleteConfirmationShown.current,
        );
      } finally {
        workflowInFlight.current.delete(entry.id);
        setWorkflowBusyIds(new Set(workflowInFlight.current));
      }
    },
    [workflowActions],
  );

  const focusTargetDomId =
    focusSection && focusSection !== 'recommended'
      ? (model.sections.find((section) => section.id === focusSection)?.domId ??
        null)
      : null;
  useEffect(() => {
    if (
      !focusSection ||
      (focusSection === 'recommended' && tab === 'all') ||
      !onFocusSectionSettled ||
      loading ||
      focusPending ||
      holdForSettle
    )
      return;
    if (focusTargetDomId) {
      const target = document.getElementById(focusTargetDomId);
      target?.scrollIntoView?.({ block: 'start' });
      if (target) {
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
      }
    }
    if (focusSection === 'installed') {
      setExpansion({ scope: expansionScope, expanded: true });
      onInstalledExpandedChange?.(true);
    }
    onFocusSectionSettled();
  }, [
    focusSection,
    focusPending,
    holdForSettle,
    focusTargetDomId,
    loading,
    onFocusSectionSettled,
    expansionScope,
    onInstalledExpandedChange,
    tab,
  ]);

  const updateIdKey = model.updateEntryIds.join('\0');
  const updateIds = useMemo(
    () => new Set(updateIdKey ? updateIdKey.split('\0') : []),
    [updateIdKey],
  );

  const signInTarget = useCallback(
    function signInTarget(
      entry: UnifiedPluginEntry,
    ): UnifiedPluginEntry | undefined {
      const attentionId = entry.integrationCopies?.attentionCopyId;
      if (attentionId !== undefined) {
        const copy = entries.find((candidate) => candidate.id === attentionId);
        if (
          copy !== undefined &&
          (copy.state === 'needs-auth' || (copy.pendingSignIns ?? 0) > 0)
        )
          return signInTarget(copy);
        return undefined;
      }
      if (entry.state === 'needs-auth') return entry;
      if ((entry.pendingSignIns ?? 0) === 0) return undefined;
      for (const row of entry.bundledServerRows ?? []) {
        const server = entries.find(
          (candidate) => candidate.id === row.entryId,
        );
        if (
          server &&
          bundledServerStandsBehindPlugin(server) &&
          (server.pendingSignIns ?? 0) > 0
        )
          return server;
      }
      return entry;
    },
    [entries],
  );

  const mcpRowInFlight = useRef(new Set<string>());
  const [mcpRowBusyIds, setMcpRowBusyIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const runMcpRowAction = useCallback(
    async (
      entry: UnifiedPluginEntry,
      action: () => unknown,
      onStart?: () => void,
    ): Promise<McpRowActionOutcome> => {
      if (mcpRowInFlight.current.has(entry.id)) return 'already-running';
      mcpRowInFlight.current.add(entry.id);
      setMcpRowBusyIds(new Set(mcpRowInFlight.current));
      try {
        onStart?.();
        await action();
        return 'completed';
      } catch (error) {
        mcpRowActions?.onError?.(
          error instanceof Error && error.message !== ''
            ? error.message
            : MCP_ROW_ACTION_FAILED,
        );
        return 'failed';
      } finally {
        mcpRowInFlight.current.delete(entry.id);
        setMcpRowBusyIds(new Set(mcpRowInFlight.current));
      }
    },
    [mcpRowActions],
  );

  const [mcpUserTests, setMcpUserTests] = useState<
    ReadonlyMap<string, McpUserTest>
  >(new Map());
  const hasMcpTimedResult =
    discoveryEnabled &&
    mcpRowActions !== undefined &&
    [...mcpUserTests].some(([entryId, kept]) => {
      if (kept.phase !== 'done' || kept.result !== 'connected') return false;
      const row = entries.find((candidate) => candidate.id === entryId);
      if (row === undefined) return false;
      const current = mcpRowActions.test(row);
      return (
        current.available &&
        current.target !== undefined &&
        sameMcpTestTarget(kept.target, current.target)
      );
    });
  const [mcpClock, setMcpClock] = useState(() => Date.now());
  useEffect(() => {
    if (!hasMcpTimedResult) return undefined;
    setMcpClock(Date.now());
    const timer = window.setInterval(
      () => setMcpClock(Date.now()),
      MCP_RESULT_TICK_MS,
    );
    return (): void => window.clearInterval(timer);
  }, [hasMcpTimedResult]);
  const runUserMcpTest = useCallback(
    async (
      entry: UnifiedPluginEntry,
      target: McpTestTarget,
      run: () => Promise<void>,
      refresh: (() => Promise<void>) | undefined,
      viaRetry = false,
    ): Promise<void> => {
      await runMcpRowAction(
        entry,
        async () => {
          let probeFailure: { readonly error: unknown } | undefined;
          try {
            await run();
            setMcpUserTests((current) =>
              new Map(current).set(entry.id, {
                target,
                phase: 'done',
                at: Date.now(),
                result: 'connected',
              }),
            );
          } catch (error) {
            setMcpUserTests((current) =>
              new Map(current).set(entry.id, {
                target,
                phase: 'done',
                at: Date.now(),
                result: 'failed',
                ...(target.configId === undefined &&
                isMcpNoConfigTestError(error)
                  ? { needsConfig: true }
                  : {}),
              }),
            );
            probeFailure = { error };
          }
          try {
            await refresh?.();
          } catch (refreshError) {
            if (probeFailure === undefined) throw refreshError;
          }
          if (probeFailure !== undefined) throw probeFailure.error;
        },
        () =>
          setMcpUserTests((current) =>
            new Map(current).set(entry.id, {
              phase: 'checking',
              target,
              viaRetry,
            }),
          ),
      );
    },
    [runMcpRowAction],
  );
  const [mcpSignInHeld, setMcpSignInHeld] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const runMcpConnectAction = useCallback(
    async (
      entry: UnifiedPluginEntry,
      action: (onProbeStarted: () => void) => unknown,
      holdSignIn = false,
    ): Promise<void> => {
      const previous = mcpUserTests.get(entry.id);
      const holds = holdSignIn && !mcpRowInFlight.current.has(entry.id);
      if (holds) setMcpSignInHeld((current) => new Set(current).add(entry.id));
      const forget = (): void => {
        setMcpUserTests((current) => {
          if (!current.has(entry.id)) return current;
          const next = new Map(current);
          next.delete(entry.id);
          return next;
        });
      };
      let endedBeforeProbe = false;
      let probeStarted = false;
      const outcome = await runMcpRowAction(
        entry,
        async () => {
          try {
            const result = await action(() => {
              probeStarted = true;
            });
            endedBeforeProbe = result === 'cancelled' && !probeStarted;
          } catch (actionError) {
            endedBeforeProbe = !probeStarted;
            throw actionError;
          }
        },
        forget,
      );
      if (
        outcome !== 'already-running' &&
        endedBeforeProbe &&
        previous !== undefined
      )
        setMcpUserTests((current) =>
          current.has(entry.id)
            ? current
            : new Map(current).set(entry.id, previous),
        );
      if (holds)
        setMcpSignInHeld((current) => {
          const next = new Set(current);
          next.delete(entry.id);
          return next;
        });
    },
    [mcpUserTests, runMcpRowAction],
  );

  const providerPluginOf = useCallback(
    function providerPluginOf(
      entry: UnifiedPluginEntry,
    ): UnifiedPluginEntry | undefined {
      const link = mcpEntryPluginLink(entry);
      return link && entries.find((candidate) => candidate.id === link.entryId);
    },
    [entries],
  );

  const openPlugin = useCallback(
    function openPlugin(plugin: UnifiedPluginEntry): void {
      if (onOpenEntryId) onOpenEntryId(plugin.id);
      else onSelectEntry(plugin);
    },
    [onOpenEntryId, onSelectEntry],
  );

  const removalMenuItem = useCallback(
    function removalMenuItem(
      entry: UnifiedPluginEntry,
    ): CustomizeRowMenuItem | null {
      if (!entryStatus?.onUninstall) return null;
      const state = entryStatus.states[entry.id];
      if (state?.kind !== 'ready') return null;
      const { item } = state;
      const target = item.uninstallTarget;
      if (
        !item.removable ||
        target === undefined ||
        removalOutcome?.canConfirm(target) === false
      )
        return null;
      const disabled = entryStatus.pendingKeys.has(
        installedItemTargetKey(target),
      );
      return {
        id: 'remove',
        label: removalMenuLabel(entry, target),
        destructive: true,
        disabled,
        onSelect: (): void => {
          if (removalOutcome !== undefined) {
            const current = committedRemoval.current;
            if (
              disabled ||
              current === null ||
              current.binding !== entryStatus ||
              current.pending !== null
            )
              return;
          }
          setRemoval({
            entry,
            target,
            description: item.uninstallDescription,
            scope: removalScope,
            outcomeScope: removalOutcome?.scopeFor(target),
            plan: entryRemovalPlan(entry, state, entryStatus.snapshot),
          });
        },
      };
    },
    [entryStatus, removalScope, removalOutcome],
  );

  const menuItems = useCallback(
    function menuItems(
      entry: UnifiedPluginEntry,
      sectionId: CustomizeSectionId,
      connect: (() => void) | undefined,
      mcpRow?: {
        readonly connectLabel?: string;
        readonly connectReason?: string;
        readonly connectRun?: () => void;
        readonly cancelSignIn?: () => void;
      },
    ): CustomizeRowMenuItem[] {
      const items: CustomizeRowMenuItem[] = [];
      const provider = providerPluginOf(entry);
      const openProvider: CustomizeRowMenuItem | undefined = provider && {
        id: 'open-plugin',
        label: `Open the ${provider.name} plugin`,
        onSelect: () => openPlugin(provider),
      };
      if (isPluginServerResult(entry))
        return openProvider ? [openProvider] : [];
      if (connect)
        items.push({
          id: 'connect',
          label: 'Connect',
          onSelect: connect,
        });
      items.push({
        id: 'details',
        label: 'Open details',
        onSelect: () => onSelectEntry(entry),
      });
      if (mcpRow && mcpRowActions) {
        const test = mcpRowActions.test(entry);
        const edit = mcpRowActions.edit(entry);
        const busy =
          mcpRowBusyIds.has(entry.id) ||
          mcpRowActions.pending?.(entry) !== undefined;
        items.push(
          {
            id: 'test',
            label: 'Test connection',
            disabled: !test.available || busy,
            disabledReason: test.available ? undefined : test.reason,
            onSelect: () => {
              if (!test.available) return;
              if (discoveryEnabled && test.target !== undefined)
                void runUserMcpTest(entry, test.target, test.run, test.refresh);
              else
                void runMcpRowAction(entry, async () => {
                  let probeFailure: { readonly error: unknown } | undefined;
                  try {
                    await test.run();
                  } catch (error) {
                    probeFailure = { error };
                  }
                  try {
                    await test.refresh?.();
                  } catch (refreshError) {
                    if (probeFailure === undefined) throw refreshError;
                  }
                  if (probeFailure !== undefined) throw probeFailure.error;
                });
            },
          },
          {
            id: 'edit',
            label: 'Edit configuration…',
            disabled: !edit.available || busy,
            disabledReason: edit.available ? undefined : edit.reason,
            onSelect: () => {
              if (edit.available) edit.run();
            },
          },
        );
        if (mcpRow.cancelSignIn !== undefined)
          items.push({
            id: 'cancel-sign-in',
            label: 'Cancel login',
            onSelect: mcpRow.cancelSignIn,
          });
        if (mcpRow.connectRun !== undefined)
          items.push({
            id: 'connect',
            label: mcpRow.connectLabel ?? 'Connect',
            disabled: busy,
            onSelect: mcpRow.connectRun,
          });
        else if (mcpRow.connectReason !== undefined)
          items.push({
            id: 'connect',
            label: mcpRow.connectLabel ?? 'Connect',
            disabled: true,
            disabledReason: mcpRow.connectReason,
            onSelect: () => undefined,
          });
      }
      if (onOpenEntryId)
        for (const requirement of entry.requirements ?? []) {
          items.push({
            id: `requirement-${requirement.key}`,
            label: `Open ${requirement.name}`,
            onSelect: () => onOpenEntryId(requirement.entryId),
          });
        }
      if (openProvider) items.push(openProvider);
      const workflow =
        workflowActions && entry.workflow ? workflowActions : undefined;
      const localCollection = entry.ref.type === 'local-collection';
      const createdCollection = localCollection && createdByViewer(entry);
      if (
        localCollection &&
        createdCollection &&
        onEditCollection &&
        sectionId === 'installed'
      )
        items.push({
          id: 'edit',
          label: 'Edit',
          onSelect: () => onEditCollection(entry),
        });
      if (
        updateIds.has(entry.id) &&
        (onUpdateEntry || updateDisabledReason?.(entry))
      )
        items.push({
          id: 'update',
          label: updateMenuLabel(entry.latestVersion),
          disabled:
            batchRunning ||
            busyIds.has(entry.id) ||
            !!updateDisabledReason?.(entry),
          disabledReason:
            updateDisabledReason?.(entry) ??
            (localCollection
              ? 'Updating replaces the items in this collection with the shared version. Resources you already use are kept.'
              : undefined),
          onSelect: () => void updateOne(entry),
        });
      if (
        localCollection &&
        !createdCollection &&
        onDuplicateCollection &&
        sectionId === 'installed'
      )
        items.push({
          id: 'duplicate',
          label: 'Duplicate to edit',
          onSelect: () => onDuplicateCollection(entry),
        });
      if (isBundledSkill(entry)) return items;
      const availability = workflow
        ? customizeWorkflowAvailability(entry, workflow)
        : undefined;
      const workflowBusy = workflowBusyIds.has(entry.id);
      if (workflow && availability) {
        items.push(
          {
            id: 'edit',
            label: WORKFLOW_ROW_MENU_LABELS.edit,
            disabled: !availability.edit.available,
            disabledReason: availability.edit.reason,
            onSelect: () => workflow.onEdit?.(entry),
          },
          {
            id: 'view-runs',
            label: WORKFLOW_ROW_MENU_LABELS.viewRuns,
            disabled: !availability.viewRuns.available,
            disabledReason: availability.viewRuns.reason,
            onSelect: () => workflow.onViewRuns?.(entry),
          },
        );
        if (entry.kind === 'automation')
          items.push({
            id: 'run-now',
            label: WORKFLOW_ROW_MENU_LABELS.runNow,
            disabled: workflowBusy || !availability.runNow.available,
            disabledReason: availability.runNow.reason,
            onSelect: () => {
              const onRunNow = workflow.onRunNow;
              if (!onRunNow) return;
              void runWorkflowAction(
                entry,
                () => onRunNow(entry),
                `Couldn't start ${entry.name}`,
              );
            },
          });
      }
      const shares = marketplaceShareMenuItems(
        entry,
        entryShareStates,
        onShareEntry,
      );
      items.push(...shares);
      if (shares.length === 0 && mcpRow) {
        const share = entryShareStates?.get(entry.id);
        items.push({
          id: 'share',
          label: 'Share…',
          disabled: true,
          disabledReason:
            share?.status === 'blocked'
              ? share.reason
              : entry.ref.type === 'mcp-server'
                ? MARKETPLACE_SHARE_BLOCKED_REASONS.standaloneMcp
                : MARKETPLACE_SHARE_BLOCKED_REASONS.unavailable,
          onSelect: () => undefined,
        });
      }
      if (
        sectionId === 'installed' &&
        entry.kind === 'skill' &&
        entry.ref.type === 'skill' &&
        entry.custom === true
      )
        items.push({
          id: 'edit',
          label: 'Edit',
          disabled: !canEditCustomSkill,
          disabledReason: canEditCustomSkill
            ? undefined
            : CUSTOM_SKILL_EDIT_UNAVAILABLE_REASON,
          onSelect: () => {
            if (canEditCustomSkill) onEditEntry?.(entry);
          },
        });
      if (workflow && availability)
        items.push({
          id: 'delete',
          label: WORKFLOW_ROW_MENU_LABELS.delete,
          destructive: true,
          disabled: workflowBusy || !availability.delete.available,
          disabledReason: availability.delete.reason,
          onSelect: () => setDeleteTarget(entry),
        });
      const removals =
        !workflow && sectionId !== 'shared-by-me'
          ? marketplaceListingMenuItems(entry, removalMenuItem)
          : [];
      items.push(...removals);
      if (removals.length === 0 && mcpRow) {
        const state = entryStatus?.states[entry.id];
        const chooseTarget = mcpHasMultipleTargets(entry);
        items.push({
          id: 'remove',
          label:
            mcpRowHasDeviceServer(entry) &&
            (!chooseTarget ||
              mcpRowActions?.removesDeviceServer?.(entry) !== false)
              ? 'Delete…'
              : 'Remove…',
          destructive: true,
          disabled: !chooseTarget,
          disabledReason: chooseTarget
            ? undefined
            : mcpRemoveDisabledReason(
                entry,
                state,
                entryStatus?.onUninstall !== undefined,
              ),
          onSelect: () => {
            if (chooseTarget) onSelectEntry(entry);
          },
        });
      }
      return items;
    },
    [
      onSelectEntry,
      onOpenEntryId,
      providerPluginOf,
      openPlugin,
      mcpRowActions,
      mcpRowBusyIds,
      runMcpRowAction,
      runUserMcpTest,
      discoveryEnabled,
      workflowActions,
      onEditCollection,
      updateIds,
      onUpdateEntry,
      updateDisabledReason,
      batchRunning,
      busyIds,
      updateOne,
      onDuplicateCollection,
      workflowBusyIds,
      runWorkflowAction,
      entryShareStates,
      onShareEntry,
      canEditCustomSkill,
      onEditEntry,
      removalMenuItem,
      entryStatus?.states,
      entryStatus?.onUninstall,
    ],
  );

  const workflowControls = useCallback(
    function workflowControls(entry: UnifiedPluginEntry) {
      if (!workflowActions || !entry.workflow) return undefined;
      const availability = customizeWorkflowAvailability(
        entry,
        workflowActions,
      );
      const enabled = entry.workflow.enabled;
      return {
        availability,
        busy: workflowBusyIds.has(entry.id),
        onRun: (): void => {
          const onRun = workflowActions.onRun;
          if (!onRun || !availability.run.available) return;
          void runWorkflowAction(
            entry,
            () => onRun(entry),
            `Couldn't start ${entry.name}`,
          );
        },
        onToggle: (): void => {
          const onSetEnabled = workflowActions.onSetEnabled;
          if (!onSetEnabled || enabled === undefined) return;
          void runWorkflowAction(
            entry,
            () => onSetEnabled(entry, !enabled),
            `Couldn't turn ${enabled ? 'off' : 'on'} ${entry.name}`,
          );
        },
      };
    },
    [workflowActions, workflowBusyIds, runWorkflowAction],
  );

  const renderWorkflowControls = useCallback(
    function renderWorkflowControls(entry: UnifiedPluginEntry): ReactNode {
      const controls = workflowControls(entry);
      if (!controls) return null;
      return <CustomizeWorkflowRowControls entry={entry} {...controls} />;
    },
    [workflowControls],
  );

  function renderRemovalDialog(): ReactNode {
    const onUninstall = entryStatus?.onUninstall;
    if (!activeRemoval) return null;
    const { entry, target, description, plan } = activeRemoval;
    const verb = removalVerb(entry, target);
    return (
      <UninstallConfirmDialog
        {...(removalRecorded
          ? { errorRecordingDisabled: true as const }
          : { errorSource: 'customize-row-remove' })}
        title={removalConfirmTitle(entry, target)}
        message={
          entry.kind === 'collection' ? (
            'This removes the collection grouping. Skills, plugins and MCP servers you already use are kept.'
          ) : plan.rows.length > 1 ? (
            <InstalledItemRemovalScope
              itemName={entry.name}
              rows={plan.rows}
              testId="customize-row-remove-scope"
            />
          ) : (
            (description ?? `This removes ${entry.name}.`)
          )
        }
        confirmLabel={verb}
        confirmDisabled={
          onUninstall === undefined ||
          removalOutcome?.canConfirm(target) === false
        }
        busyLabel={removalBusyLabel(verb)}
        fallbackErrorMessage={removalFallbackError(verb)}
        dataTestId="customize-row-remove-dialog"
        confirmTestId="customize-row-remove-confirm"
        cancelTestId="customize-row-remove-cancel"
        onConfirm={async (): Promise<string | null> => {
          if (!onUninstall) return removalFallbackError(verb);
          if (removalOutcome !== undefined) {
            const current = committedRemoval.current;
            if (
              current === null ||
              current.pending !== activeRemoval ||
              current.binding !== entryStatus ||
              !removalOutcome.canConfirm(target)
            )
              return removalFallbackError(verb);
            setSubmittedRemoval(activeRemoval);
          }
          const reportCleanup = captureMcpDeleteCleanupReporter();
          const outcome = await onUninstall(
            target,
            plan.companions.length > 0 ? plan.companions : undefined,
          );
          if (outcome.ok && outcome.copiesNotRemoved !== undefined)
            entryStatus?.onWarning?.(copiesNotRemovedMessage(entry.name));
          if (
            removalOutcome !== undefined &&
            committedRemoval.current?.pending !== activeRemoval
          )
            return removalFallbackError(verb);
          setRemovalRecorded(
            !outcome.ok &&
              recordedErrorOf(Reflect.get(outcome, 'cause')) !== undefined,
          );
          if (
            outcome.cleanupIncomplete === true &&
            target.kind === 'mcp-server' &&
            reportCleanup
          ) {
            reportCleanup({
              serverId: target.serverId,
              serverName: entry.name,
            });
            return null;
          }
          return outcome.ok
            ? null
            : (outcome.message ?? removalFallbackError(verb));
        }}
        onCancel={(): void => {
          if (
            removalOutcome !== undefined &&
            committedRemoval.current?.pending !== activeRemoval
          )
            return;
          setRemoval(null);
          setSubmittedRemoval(null);
        }}
        onUninstalled={(): void => {
          const current = committedRemoval.current;
          if (
            removalOutcome !== undefined &&
            current?.pending !== activeRemoval
          )
            return;
          setRemoval(null);
          setSubmittedRemoval(null);
          const binding =
            removalOutcome === undefined ? entryStatus : current?.binding;
          binding?.onUninstalled?.(entry);
        }}
      />
    );
  }

  const renderUpdateAction = useCallback(
    function renderUpdateAction(entry: UnifiedPluginEntry): ReactNode {
      const updating = busyIds.has(entry.id);
      const version = displayVersion(entry.latestVersion);
      const reason = updateDisabledReason?.(entry);
      const explanation =
        reason ??
        (entry.ref.type === 'local-collection'
          ? 'Updating replaces the items in this collection with the shared version. Resources you already use are kept.'
          : undefined);
      const summary = collectionUpdateSummaries?.get(entry.id);
      const date = formatDateOrEmpty(entry.sharedSource?.updatedAt);
      const updateTooltip = [
        summary ?? (version ? `Update to ${version}` : 'Update available'),
        date,
        reason ?? 'Click to update',
        reason ? undefined : explanation,
      ]
        .filter(Boolean)
        .join(' · ');
      return (
        <Tooltip
          label={<span className={REPLAY_BLOCK_CLASS}>{updateTooltip}</span>}
          contentClassName="max-w-sm whitespace-normal break-words"
        >
          <Button
            iconOnly
            size="sm"
            variant="ghost"
            data-testid={`customize-update-${entry.id}`}
            aria-label={`Update ${entry.name}`}
            disabled={updating || batchRunning || !!reason}
            aria-disabled={!!reason || undefined}
            aria-description={explanation}
            aria-busy={updating}
            onClick={() => void updateOne(entry)}
          >
            <DownloadIcon size="sm" aria-hidden="true" />
          </Button>
        </Tooltip>
      );
    },
    [
      busyIds,
      updateDisabledReason,
      collectionUpdateSummaries,
      batchRunning,
      updateOne,
    ],
  );

  const renderRow = useCallback(
    function renderRow(
      entry: UnifiedPluginEntry,
      section: Pick<CustomizeSectionModel, 'id' | 'showEntryTypes'>,
    ): ReactNode {
      const signIn = onConnectEntry ? signInTarget(entry) : undefined;
      const connect =
        onConnectEntry && signIn
          ? (): void => {
              trackPick(entry, 'connect');
              onConnectEntry(signIn);
            }
          : undefined;
      const statusState =
        entryStatus?.states[entry.installedEntryId ?? entry.id];
      const providerListings = entry.marketplaceListings;
      const dimmingState = entryStatus?.states[statusEntryIdOf(entry)];
      const mcpConnection =
        mcpRowActions &&
        section.id === 'installed' &&
        entry.kind === 'app' &&
        entry.bundledBy === undefined
          ? (entry.connection ?? entry.aggregateConnection)
          : undefined;
      const mcpHealth =
        mcpRowActions && mcpConnection && mcpConnection.provider !== true
          ? ((): McpRowPresentation => {
              const test = mcpRowActions.test(entry);
              const connectAction = mcpRowActions.connect(entry);
              const pending = mcpRowActions.pending?.(entry);
              const disabled =
                entry.aggregateConnection === undefined &&
                dimmingState?.kind === 'ready' &&
                dimmingState.item.status === 'disabled';
              const model = mcpRowHealthModel(mcpConnection, {
                disabled,
                canTest: test.available,
              });
              const keptTest = discoveryEnabled
                ? mcpUserTests.get(entry.id)
                : undefined;
              const userTest =
                keptTest !== undefined &&
                test.available &&
                test.target !== undefined &&
                sameMcpTestTarget(keptTest.target, test.target)
                  ? keptTest
                  : undefined;
              const showUserTestResult =
                !disabled && mcpConnection.disabled !== true;
              const keptFailure =
                userTest?.phase === 'done' &&
                userTest.result === 'failed' &&
                model.tone !== 'attention';
              const cachedFailure =
                model.tone === 'destructive' && userTest === undefined;
              const retryRunning =
                userTest?.phase === 'checking' &&
                userTest.viaRetry &&
                model.tone !== 'attention';
              const cachedDestructive = model.tone === 'destructive';
              const failureText = cachedDestructive
                ? model.text
                : "Couldn't connect";
              const needsConfig =
                keptFailure &&
                userTest?.phase === 'done' &&
                userTest.needsConfig === true;
              const unreachable: CustomizeRowFailure | undefined =
                discoveryEnabled &&
                !disabled &&
                mcpConnection.disabled !== true &&
                pending === undefined &&
                (cachedFailure || keptFailure || retryRunning)
                  ? needsConfig
                    ? {
                        label: 'Needs a configuration',
                        reason: MCP_MANAGEMENT_REASONS.noConfig,
                        tone: 'destructive',
                        alongsideSignIn: true,
                      }
                    : {
                        label: failureText,
                        reason: `${failureText} to ${entry.name}.${
                          cachedDestructive &&
                          model.checkedAt !== undefined &&
                          mcpRowActions.formatTimestamp
                            ? ` Checked ${mcpRowActions.formatTimestamp(model.checkedAt)}.`
                            : ''
                        }`,
                        tone: 'destructive',
                        alongsideSignIn: true,
                        retryLabel: 'Reconnect',
                        retryBusyLabel: 'Reconnecting…',
                        retryBusy: mcpRowBusyIds.has(entry.id) || retryRunning,
                        ...(mcpHasMultipleTargets(entry)
                          ? mcpRowActions.reconnectsInDetails?.(entry) === false
                            ? {}
                            : { retry: (): void => onSelectEntry(entry) }
                          : test.available && test.target !== undefined
                            ? {
                                retry: (): void => {
                                  if (test.target !== undefined)
                                    void runUserMcpTest(
                                      entry,
                                      test.target,
                                      test.run,
                                      test.refresh,
                                      true,
                                    );
                                },
                              }
                            : {}),
                      }
                  : undefined;
              const hideHealth =
                discoveryEnabled &&
                (disabled ||
                  mcpConnection.disabled === true ||
                  unreachable !== undefined ||
                  (model.tone !== 'attention' && model.tone !== 'destructive'));
              const busy = mcpRowBusyIds.has(entry.id) || pending !== undefined;
              const severalConnections = mcpHasMultipleTargets(entry);
              const signsIn =
                model.action === 'connect' || model.action === 'reconnect';
              const connectLabel =
                model.action === 'reconnect' ? 'Reconnect' : 'Connect';
              const attention = signsIn && model.tone === 'attention';
              const inline =
                !attention && pending === undefined
                  ? undefined
                  : severalConnections
                    ? {
                        label: 'Open details',
                        busyLabel: 'Open details',
                        accessibleName: `Open details for ${entry.name}`,
                        busy: false,
                        onClick: (): void => onSelectEntry(entry),
                      }
                    : connectAction.available || pending !== undefined
                      ? {
                          label: connectLabel,
                          busyLabel: 'Connecting…',
                          accessibleName: `${connectLabel} ${entry.name}`,
                          busy,
                          onClick: (): void => {
                            if (connectAction.available)
                              void runMcpConnectAction(
                                entry,
                                connectAction.run,
                              );
                          },
                        }
                      : undefined;
              const signInAction =
                inline && !pending?.authorizationUrl
                  ? { busy: inline.busy, run: inline.onClick }
                  : undefined;
              const keptResultShown =
                userTest?.phase === 'done' &&
                !pending?.authorizationUrl &&
                showUserTestResult &&
                !(attention && signInAction === undefined);
              const resultNode =
                userTest?.phase === 'checking' ? (
                  <McpRowCheckFeedback
                    kind="checking"
                    testId={`customize-row-health-${entry.id}`}
                  />
                ) : userTest?.phase === 'done' && keptResultShown ? (
                  userTest.result === 'connected' ? (
                    <McpRowCheckFeedback
                      kind="connected"
                      checkedAgo={formatMcpResultAge(userTest.at, mcpClock)}
                      testId={`customize-row-health-${entry.id}`}
                    />
                  ) : (
                    <McpRowCheckFeedback
                      kind="failed"
                      testId={`customize-row-health-${entry.id}`}
                    />
                  )
                ) : null;
              const slotSignIn =
                signInAction !== undefined &&
                (resultNode !== null || mcpSignInHeld.has(entry.id)) ? (
                  <CustomizeRowSignInStatus
                    entryId={entry.id}
                    signIn={{
                      accessibleName: `Log in to ${entry.name}`,
                      busy: signInAction.busy,
                      run:
                        !severalConnections && connectAction.available
                          ? (): void => {
                              if (connectAction.available)
                                void runMcpConnectAction(
                                  entry,
                                  connectAction.run,
                                  true,
                                );
                            }
                          : signInAction.run,
                    }}
                  />
                ) : null;
              const checkedLabel =
                model.checkedAt !== undefined && mcpRowActions.formatTimestamp
                  ? `Checked ${mcpRowActions.formatTimestamp(model.checkedAt)}`
                  : undefined;
              return {
                connectLabel,
                ...(unreachable ? { unreachable } : {}),
                ...(signInAction && slotSignIn === null
                  ? { signIn: signInAction }
                  : {}),
                cancelSignIn: pending?.onCancel,
                connectRun:
                  signsIn && inline === undefined && connectAction.available
                    ? (): void => {
                        if (severalConnections) onSelectEntry(entry);
                        else void runMcpConnectAction(entry, connectAction.run);
                      }
                    : undefined,
                connectReason:
                  signsIn && !severalConnections && !connectAction.available
                    ? connectAction.reason
                    : undefined,
                node:
                  resultNode !== null || slotSignIn !== null ? (
                    <KeptResultBesideSignIn
                      entryId={entry.id}
                      signIn={slotSignIn}
                    >
                      {resultNode}
                    </KeptResultBesideSignIn>
                  ) : hideHealth &&
                    !(
                      discoveryEnabled && pending?.authorizationUrl
                    ) ? null : pending?.authorizationUrl ? (
                    discoveryEnabled ? (
                      <McpSignInPendingLine
                        serviceName={entry.name}
                        authorizationUrl={pending.authorizationUrl}
                        onCancel={pending.onCancel}
                        dataTestId={`customize-row-sign-in-${entry.id}`}
                      />
                    ) : (
                      <McpSignInPendingStatus
                        variant="row"
                        serviceName={entry.name}
                        dataTestId={`customize-row-health-${entry.id}`}
                      />
                    )
                  ) : (
                    <McpRowHealth
                      name={entry.name}
                      model={
                        busy && !discoveryEnabled
                          ? { ...model, text: 'Checking…', tone: 'neutral' }
                          : model
                      }
                      testId={`customize-row-health-${entry.id}`}
                      checkedLabel={checkedLabel}
                      announce={busy && !discoveryEnabled}
                    />
                  ),
                inlineAction: pending?.authorizationUrl ? (
                  discoveryEnabled ? null : (
                    <McpSignInPendingActions
                      variant="compact"
                      serviceName={entry.name}
                      authorizationUrl={pending.authorizationUrl}
                      onCancel={pending.onCancel}
                      dataTestId={`customize-row-sign-in-${entry.id}`}
                    />
                  )
                ) : (
                  !discoveryEnabled &&
                  inline && (
                    <Button
                      type="button"
                      size="compact"
                      variant="secondary"
                      disabled={inline.busy}
                      aria-label={inline.accessibleName}
                      aria-busy={inline.busy}
                      data-testid={`customize-row-health-${entry.id}-action`}
                      onClick={inline.onClick}
                    >
                      {inline.busy ? inline.busyLabel : inline.label}
                    </Button>
                  )
                ),
              };
            })()
          : undefined;
      const showsConnectionBadge =
        mcpHealth !== undefined ||
        (entry.connection !== undefined &&
          entry.connection.status !== 'unknown');
      const showStatusControl =
        statusState !== undefined &&
        !(statusState.kind === 'read-only' && showsConnectionBadge);
      const statusListings =
        providerListings ?? (showStatusControl ? [entry] : []);
      const installedStatusControls =
        entryStatus &&
        statusListings.flatMap((listing) => {
          const state =
            entryStatus.states[listing.installedEntryId ?? listing.id];
          if (!state) return [];
          const provider = providerListings
            ? listing.marketplaceProvider
            : undefined;
          return (
            <span
              key={listing.id}
              data-testid="customize-row-status-slot"
              className={
                provider
                  ? 'flex shrink-0 items-center gap-1'
                  : 'flex min-w-28 shrink-0 justify-start'
              }
            >
              {provider && (
                <span className="text-xs fg-secondary">{provider}</span>
              )}
              <InstalledItemStatusControl
                itemName={
                  provider ? `${listing.name} (${provider})` : listing.name
                }
                state={state}
                pendingKeys={entryStatus.pendingKeys}
                onSetStatus={entryStatus.onSetStatus}
                onError={entryStatus.onError}
                testId={`plugins-entry-status-${listing.id}`}
              />
            </span>
          );
        });
      const installed =
        entry.state !== 'available' ||
        entry.installedEntryId !== undefined ||
        statusState?.kind === 'ready' ||
        statusState?.kind === 'fixed' ||
        entry.installedVia !== undefined ||
        entry.bundledBy !== undefined;
      const updateEntry = entries.find(
        (candidate) =>
          candidate.id === (entry.installedEntryId ?? entry.id) &&
          updateIds.has(candidate.id),
      );
      const updateReason = updateDisabledReason?.(entry);
      const providerPlugin = providerPluginOf(entry);
      const missingProvider =
        mcpEntryPluginLink(entry) !== undefined && providerPlugin === undefined;
      const mcpMenu = mcpConnection ? (mcpHealth ?? {}) : undefined;
      const updateTarget =
        section.id === 'browse'
          ? installed &&
            (updateEntry ??
              (entry.kind === 'collection' && entry.updateAvailable
                ? entry
                : undefined))
          : section.id === 'installed' && updateIds.has(entry.id)
            ? entry
            : undefined;
      const rowUpdate: CustomizeRowUpdate | undefined = !discoveryEnabled
        ? undefined
        : updateTarget
          ? {
              busy: batchRunning || busyIds.has(updateTarget.id),
              ...(onUpdateEntry &&
              updateDisabledReason?.(updateTarget) === undefined
                ? { run: (): void => void updateOne(updateTarget) }
                : {}),
            }
          : section.id === 'installed' &&
              entryHasUpdate(entry, supportedUpdateKinds)
            ? {}
            : undefined;
      const mcpSignIn = mcpHealth?.signIn;
      const rowSignIn: CustomizeRowSignIn | undefined = !discoveryEnabled
        ? undefined
        : mcpSignIn
          ? {
              accessibleName: `Log in to ${entry.name}`,
              busy: mcpSignIn.busy,
              run: mcpSignIn.run,
            }
          : !mcpHealth && connect
            ? {
                accessibleName: `Log in to ${signIn?.name ?? entry.name}`,
                run: connect,
              }
            : undefined;
      const splitAction = ((): CustomizeRowSplitAction | null | undefined => {
        if (!discoveryEnabled) return undefined;
        return customizeListRowAction({
          entry,
          ...(defaultHarness ? { defaultHarness } : {}),
          workflow: workflowControls(entry),
          bundledSkill: isBundledSkill(entry)
            ? {
                state:
                  dimmingState?.kind === 'loading' ||
                  (dimmingState?.kind === 'ready' &&
                    dimmingState.item.status !== null)
                    ? dimmingState
                    : undefined,
                reason: bundledSkillStatusReason(entry.bundledBy.name),
              }
            : undefined,
          installedVia:
            section.id === 'browse' && entry.installedVia
              ? {
                  pluginName: entry.installedVia.name,
                  open: providerPlugin
                    ? (): void => openPlugin(providerPlugin)
                    : undefined,
                }
              : undefined,
          add: onAddEntry ? (addTrackedEntry ?? onAddEntry) : undefined,
          installed: installed || section.id !== 'browse',
          statuses: entryStatus
            ? statusListings.flatMap((listing) => {
                const state =
                  entryStatus.states[listing.installedEntryId ?? listing.id];
                return state
                  ? [
                      {
                        listing,
                        state,
                        ...(providerListings && listing.marketplaceProvider
                          ? { provider: listing.marketplaceProvider }
                          : {}),
                      },
                    ]
                  : [];
              })
            : [],
          pendingKeys: entryStatus?.pendingKeys ?? new Set(),
          onSetStatus: entryStatus?.onSetStatus,
          onError: entryStatus?.onError,
          ...(discoveryEnabled
            ? {
                onStatusOutcome: (outcome): void =>
                  recordStatusOutcome(entry.id, statusScope, outcome),
              }
            : {}),
        });
      })();
      const row = (unshareItem?: CustomizeRowMenuItem): ReactNode => (
        <CustomizeInstalledRow
          key={contextKey}
          entry={entry}
          brandName={brandName}
          sectionId={section.id}
          primaryTestId={
            section.id === 'browse' ? `plugins-entry-${entry.id}` : undefined
          }
          menuTestId={
            section.id === 'browse'
              ? `plugins-entry-menu-${entry.id}`
              : undefined
          }
          selected={entry.id === selectedEntryId}
          showEntryType={section.showEntryTypes && !modal && !discoveryEnabled}
          harnessesInUse={harnessesInUse}
          onSelect={(selected) => {
            if (!missingProvider) trackPick(selected, 'open');
            if (providerPlugin) openPlugin(providerPlugin);
            else if (!missingProvider) onSelectEntry(selected);
          }}
          href={
            missingProvider
              ? undefined
              : hrefForEntry?.(providerPlugin ?? entry)
          }
          menuItems={[
            ...menuItems(
              entry,
              section.id,
              mcpHealth ? undefined : connect,
              mcpMenu,
            ),
            ...(unshareItem ? [unshareItem] : []),
          ]}
          status={
            isBundledSkill(entry) ? (
              <span
                data-testid="customize-row-status-slot"
                className="flex min-w-28 shrink-0 justify-start"
              >
                {dimmingState?.kind === 'ready' &&
                dimmingState.item.status !== null ? (
                  <InstalledItemStatusPicker
                    itemName={entry.name}
                    status={dimmingState.item.status}
                    disabledReason={bundledSkillStatusReason(
                      entry.bundledBy.name,
                    )}
                    testId={`plugins-entry-status-${entry.id}`}
                  />
                ) : dimmingState?.kind === 'loading' && entryStatus ? (
                  <InstalledItemStatusControl
                    itemName={entry.name}
                    state={dimmingState}
                    pendingKeys={entryStatus.pendingKeys}
                    testId={`plugins-entry-status-${entry.id}`}
                  />
                ) : (
                  <InstalledItemStatusUnavailable
                    itemName={entry.name}
                    reason={bundledSkillStatusReason(entry.bundledBy.name)}
                    testId={`plugins-entry-status-${entry.id}-unavailable`}
                  />
                )}
              </span>
            ) : section.id === 'browse' && entry.installedVia ? (
              <span className="flex shrink-0 justify-end">
                <Button
                  size="compact"
                  type="button"
                  variant="secondary"
                  className="max-w-full"
                  data-testid={`plugins-entry-installed-via-${entry.id}`}
                  aria-label={`Open plugin ${entry.installedVia.name}`}
                  disabled={providerPlugin === undefined}
                  onClick={() => {
                    if (providerPlugin) openPlugin(providerPlugin);
                  }}
                >
                  Open plugin
                </Button>
              </span>
            ) : section.id === 'browse' && !installed && onAddEntry ? (
              <span className="flex w-36 shrink-0 justify-end">
                <MarketplaceInstallButton
                  entry={entry}
                  onAdd={addTrackedEntry ?? onAddEntry}
                />
              </span>
            ) : (
              (renderStatus?.(entry) ??
              renderWorkflowControls(entry) ??
              installedStatusControls)
            )
          }
          McpServerLogoComponent={McpServerLogoComponent}
          health={mcpHealth?.node}
          inlineAction={mcpHealth?.inlineAction}
          placement={mcpHealth ? entry.placement : undefined}
          onConnect={connect}
          connectName={signIn?.name}
          dimmed={
            section.id === 'installed' &&
            dimmingState?.kind === 'ready' &&
            dimmingState.item.status === 'disabled'
          }
          skillMatch={model.skillMatches.get(entry.id)}
          recommended={
            discoveryEnabled &&
            tab === 'all' &&
            searchActive &&
            entry.curatedRecommended === true &&
            entry.ref.type === 'curated-mcp'
          }
          discovery={discoveryEnabled}
          onRetryHarnessInstall={onRetryHarnessInstall}
          splitAction={splitAction}
          signIn={rowSignIn}
          update={rowUpdate}
          failure={
            discoveryEnabled
              ? (statusFailureFor(entry, section.id) ?? mcpHealth?.unreachable)
              : undefined
          }
          actions={
            section.id === 'browse' &&
            installed &&
            (updateEntry ||
              (entry.kind === 'collection' && entry.updateAvailable)) &&
            (onUpdateEntry || updateReason)
              ? renderUpdateAction(updateEntry ?? entry)
              : (section.id === 'updates' && (onUpdateEntry || updateReason)) ||
                  (section.id === 'installed' &&
                    updateIds.has(entry.id) &&
                    onUpdateEntry)
                ? renderUpdateAction(entry)
                : undefined
          }
        />
      );
      return section.id === 'shared-by-me'
        ? (renderSharedActions?.(entry, row) ?? row())
        : row();
    },
    [
      onConnectEntry,
      onRetryHarnessInstall,
      trackPick,
      addTrackedEntry,
      signInTarget,
      entryStatus,
      entries,
      updateIds,
      updateDisabledReason,
      selectedEntryId,
      onSelectEntry,
      providerPluginOf,
      openPlugin,
      mcpRowActions,
      mcpRowBusyIds,
      runMcpConnectAction,
      runUserMcpTest,
      mcpUserTests,
      mcpSignInHeld,
      mcpClock,
      hrefForEntry,
      menuItems,
      onAddEntry,
      renderStatus,
      renderWorkflowControls,
      workflowControls,
      batchRunning,
      busyIds,
      updateOne,
      McpServerLogoComponent,
      brandName,
      onUpdateEntry,
      renderUpdateAction,
      renderSharedActions,
      discoveryEnabled,
      searchActive,
      tab,
      statusFailureFor,
      contextKey,
      recordStatusOutcome,
      statusScope,
      supportedUpdateKinds,
      model.skillMatches,
      modal,
      harnessesInUse,
    ],
  );

  function renderInstalled(section: CustomizeSectionModel): ReactNode {
    const state = section.inventoryState ?? 'ready';
    return (
      <>
        {!discoveryEnabled &&
          customizeTabHasInstalledStatuses(tab) &&
          state === 'ready' &&
          installedStatusInventory !== 'unavailable' &&
          (section.entries.length > 0 || statusFilter !== undefined) && (
            <p
              data-testid="customize-installed-status-description"
              className="pt-3 text-xs fg-tertiary"
            >
              {INSTALLED_ITEM_STATUS_DESCRIPTION_LINE}
              {tab === 'app' && section.footnote ? ` ${section.footnote}` : ''}
            </p>
          )}
        {state === 'ready' &&
          section.entries.length === 0 &&
          (readsPending && !searchActive && !statusFilter ? (
            <CustomizeStillLoading />
          ) : emptyState && !searchActive && !statusFilter ? (
            emptyState
          ) : (
            <EmptyStateRow
              testId="customize-installed-empty"
              title={
                statusFilter
                  ? searchActive
                    ? searchEmptyMessage
                    : installedStatusFilterEmptyText(statusFilter)
                  : tab === 'collection'
                    ? 'No collections yet. Add a collection to group items you use together.'
                    : 'Nothing is installed yet. Add items from Available.'
              }
            />
          ))}
        {section.entries.length > 0 && (
          <CustomizeInstalledList
            sectionId={section.id}
            entries={section.entries}
            previewLimit={section.previewLimit}
            onShowAll={() => {
              setExpansion({ scope: expansionScope, expanded: true });
              onInstalledExpandedChange?.(true);
            }}
            renderRow={(entry) => renderRow(entry, section)}
          />
        )}
        {section.installedFootnote !== undefined && (
          <p
            data-testid="customize-installed-footnote"
            className="pt-2 text-xs fg-tertiary"
          >
            {section.installedFootnote}
          </p>
        )}
        {section.footnote &&
          tab !== 'collection' &&
          (tab !== 'app' || installedStatusInventory === 'unavailable') &&
          state === 'ready' &&
          section.entries.length > 0 && (
            <p
              data-testid="customize-installed-footnote"
              className="pt-3 text-xs fg-tertiary"
            >
              {section.footnote}
            </p>
          )}
        {state === 'loading' && section.entries.length === 0 && (
          <p
            role="status"
            data-testid="customize-installed-loading"
            className="px-0 pb-3 pt-6 text-s fg-secondary"
          >
            Loading installed items…
          </p>
        )}
        {state === 'error' && (
          <div className="pt-3">
            <Notice
              errorSource="customize-installed-error"
              intent="destructive"
              data-testid="customize-installed-error"
              actions={
                onRetryInventory ? (
                  <NoticeButton onClick={onRetryInventory}>
                    Try again
                  </NoticeButton>
                ) : undefined
              }
            >
              Couldn’t load installed items.
            </Notice>
          </div>
        )}
        {state === 'unavailable' && (
          <CustomizeInstalledUnavailable
            title={installedUnavailable.title}
            body={installedUnavailable.body}
            action={installedUnavailable.action}
          />
        )}
        {(state === 'unavailable' || state === 'error') &&
          section.entries.length === 0 &&
          readsPending &&
          !searchActive &&
          !statusFilter && <CustomizeStillLoading />}
      </>
    );
  }

  const renderBrowseEntry = useCallback(
    (entry: UnifiedPluginEntry): ReactNode =>
      renderRow(entry, { id: 'browse', showEntryTypes: tab === 'all' }),
    [renderRow, tab],
  );

  function renderBrowse(section: CustomizeSectionModel): ReactNode {
    if (tab === 'collection') {
      return (
        <CustomizeInstalledList
          sectionId={section.id}
          entries={section.entries}
          renderRow={(entry) => renderRow(entry, section)}
        />
      );
    }
    const sections: PluginsDiscoverySection[] = section.groups
      ? section.groups.map((group) =>
          groupSection(group, section.showEntryTypes, onExpandBrowseGroup),
        )
      : [
          {
            id: tab === 'all' ? 'marketplace' : TYPE_TAB_SECTION_IDS[tab],
            title: '',
            entries: [...section.entries],
            showEntryTypes: section.showEntryTypes,
          },
        ];
    return (
      <div className={section.groups ? 'pt-1' : 'pt-3'}>
        <PluginsDiscoveryList
          nested={section.groups !== undefined}
          sections={sections}
          renderEntry={renderBrowseEntry}
          selectedEntryId={selectedEntryId}
          onSelectEntry={selectTrackedEntry}
          onAddEntry={addTrackedEntry}
          entryShareStates={entryShareStates}
          onShareEntry={onShareEntry}
          onConnectEntry={connectTrackedEntry}
          onOpenEntryId={onOpenEntryId}
          emptyMessage={
            section.emptyReason === 'pipeline-filters'
              ? 'No workflows match these filters.'
              : searchEmptyMessage
          }
          McpServerLogoComponent={McpServerLogoComponent}
          hrefForEntry={hrefForEntry}
          entryStatus={entryStatus}
        />
      </div>
    );
  }

  const remainingBrowseActions =
    tab === 'workflow' &&
    !model.sections.some((section) => section.id === 'browse')
      ? browseActions
      : null;
  const recommendedEntryFor: RecommendedConnectorEntryFor = (serverKey) => {
    const value = entries.find(
      ({ ref }) => ref.type === 'curated-mcp' && ref.key === serverKey,
    );
    return (
      value && {
        value,
        open: (): void => onSelectEntry(value),
        href: hrefForEntry?.(value),
      }
    );
  };
  const recommendedShown = modal && mode === 'recommended';
  if (recommendedShown)
    return (
      <div data-testid="customize-recommended" className="flex flex-col">
        <RecommendedConnectorsSection
          key={contextKey}
          host={props.mcpNeedsYou}
          reveal={focusSection === 'recommended'}
          onRevealSettled={onFocusSectionSettled}
          McpServerLogoComponent={McpServerLogoComponent}
          entryFor={recommendedEntryFor}
        />
        <p className="hidden py-10 text-center text-s fg-secondary only:block">
          Nothing is recommended right now.
        </p>
      </div>
    );
  if (holdForSettle) return <CustomizeFirstLoadSpinner />;

  if (loading && !(readsPending && deadlinePassed))
    return <PluginsDiscoveryListLoading />;

  if (model.sections.length === 0) {
    const discoveryFiltered =
      picked ||
      customizeDiscoveryFilterCount(
        customizeDiscoveryFiltersForTab(currentDiscoveryFilters, tab),
      ) > 0;
    if (sharedWithMeOnly && !searchActive && !discoveryFiltered)
      return (
        <div data-testid="customize-sections" data-result-count={0}>
          {remainingBrowseActions}
          <SearchEmptyState
            testId="customize-sections-empty"
            title="Nothing on this tab has been shared with you."
            actionLabel="Show everything"
            onAction={(): void => setSharedWithMeActive(false)}
            actionTestId="customize-sections-clear-shared"
          />
        </div>
      );
    if (discoveryFiltered && !searchActive)
      return (
        <div data-testid="customize-sections" data-result-count={0}>
          {remainingBrowseActions}
          <SearchEmptyState
            testId="customize-sections-empty"
            title="Nothing matches these filters."
            actionLabel="Clear filters"
            onAction={(): void => {
              setDiscoveryFilters(DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS);
              setPicks(NO_CUSTOMIZE_PICKS);
            }}
            actionTestId="customize-sections-clear-filters"
          />
        </div>
      );
    const filtered =
      searchActive ||
      !!pipelineCategory ||
      (pipelineFilters !== undefined && pipelineFiltersActive(pipelineFilters));
    return (
      <div data-testid="customize-sections" data-result-count={0}>
        {remainingBrowseActions}
        {filtered ? (
          <SearchEmptyState
            testId="customize-sections-empty"
            title={searchEmptyMessage}
            actionLabel={searchActive ? 'Clear search' : undefined}
            onAction={searchActive ? onClearSearch : undefined}
            actionTestId="customize-sections-clear-search"
          />
        ) : readsPending ? (
          <CustomizeStillLoading />
        ) : !emptyState ? (
          <p
            data-testid="customize-sections-empty"
            className="py-10 text-center text-s fg-secondary"
          >
            {emptyMessage}
          </p>
        ) : (
          emptyState
        )}
      </div>
    );
  }

  return (
    <Stack
      data-testid="customize-sections"
      data-result-count={model.resultCount}
      gap="hero"
    >
      {searchActive && (
        <p
          data-testid="customize-result-count"
          aria-live="polite"
          className="sr-only"
        >
          {model.resultCount === 1
            ? '1 result'
            : `${model.resultCount} results`}
        </p>
      )}
      {model.sections.map((section) => (
        <CustomizeSection
          key={section.id}
          domId={section.domId}
          bare={modal}
          collapsible={
            !modal &&
            !searchActive &&
            (section.id === 'installed' || section.id === 'browse')
              ? {
                  collapsed: foldedSections.has(section.id),
                  onToggle: (): void => toggleFoldedSection(section.id),
                }
              : undefined
          }
          title={section.title}
          count={
            section.count === 0 &&
            (section.inventoryState ?? 'ready') !== 'ready'
              ? undefined
              : section.count
          }
          footnote={tab === 'collection' ? section.footnote : undefined}
          actions={
            section.id === 'updates' && model.showUpdateAll && onUpdateEntry ? (
              <Button
                type="button"
                size="compact"
                data-testid="customize-update-all"
                disabled={batchRunning || busyIds.size > 0}
                aria-busy={batchRunning}
                onClick={() => void updateAll()}
              >
                {batchRunning ? 'Updating…' : 'Update all'}
              </Button>
            ) : section.id === 'installed' || section.id === 'results' ? (
              <div className="flex items-center gap-2">
                {discoveryEnabled && (
                  <CustomizeUpdateAllLink
                    entries={section.entries.filter((entry) =>
                      batchableIds.has(entry.id),
                    )}
                    updateIds={updateIds}
                    canUpdate={(entry) =>
                      onUpdateEntry !== undefined &&
                      updateDisabledReason?.(entry) === undefined
                    }
                    busy={batchRunning || busyIds.size > 0}
                    onUpdateAll={(entries) => void runBatch(entries)}
                  />
                )}
                {section.id === 'installed' && installedActions}
                {tab === 'collection' && onCreateCollection && (
                  <Button
                    size="compact"
                    type="button"
                    data-testid="customize-add-collection"
                    onClick={onCreateCollection}
                    variant="secondary"
                  >
                    Add collection
                  </Button>
                )}
              </div>
            ) : section.id === 'browse' && tab === 'workflow' ? (
              browseActions
            ) : undefined
          }
        >
          {section.id === 'installed' ? (
            renderInstalled(section)
          ) : section.id === 'browse' ? (
            renderBrowse(section)
          ) : (
            <CustomizeInstalledList
              sectionId={section.id}
              entries={section.entries}
              renderRow={(entry) =>
                renderRow(
                  entry,
                  section.id === 'results'
                    ? {
                        id: section.installedResultIds?.has(entry.id)
                          ? 'installed'
                          : 'browse',
                        showEntryTypes: section.showEntryTypes,
                      }
                    : section,
                )
              }
            />
          )}
        </CustomizeSection>
      ))}
      {discoveryEnabled &&
        searchActive &&
        model.skillMatches.size > 0 &&
        model.skillMatches.size === model.resultCount && (
          <p
            data-testid="customize-skill-match-hint"
            className="text-s fg-tertiary"
          >
            No other matches. Skills inside plugins are shown with their plugin.
          </p>
        )}
      {remainingBrowseActions}
      {deleteTarget && (
        <>
          <PresenceFlag onShownChange={setDeleteConfirmationShown} />
          <UninstallConfirmDialog
            errorSource="customize-workflow-delete"
            title={`Delete "${deleteTarget.name}"?`}
            message="This cannot be undone."
            confirmLabel="Delete"
            busyLabel="Deleting…"
            fallbackErrorMessage={`Couldn't delete ${deleteTarget.name}`}
            dataTestId="customize-workflow-delete"
            confirmTestId="customize-workflow-delete-confirm"
            cancelTestId="customize-workflow-delete-cancel"
            onConfirm={() => deleteWorkflow(deleteTarget)}
            onUninstalled={() => setDeleteTarget(null)}
            onCancel={() => setDeleteTarget(null)}
          />
        </>
      )}
      {renderRemovalDialog()}
    </Stack>
  );
}

function CustomizeUpdateAllLink({
  entries,
  updateIds,
  canUpdate,
  busy,
  onUpdateAll,
}: {
  readonly entries: readonly UnifiedPluginEntry[];
  readonly updateIds: ReadonlySet<string>;
  readonly canUpdate: (entry: UnifiedPluginEntry) => boolean;
  readonly busy: boolean;
  readonly onUpdateAll: (entries: readonly UnifiedPluginEntry[]) => void;
}): JSX.Element | null {
  const updatable = entries.filter(
    (entry) => updateIds.has(entry.id) && canUpdate(entry),
  );
  if (updatable.length === 0) return null;
  return (
    <Button
      type="button"
      size="compact"
      variant="secondary"
      data-testid="customize-update-all"
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={() => onUpdateAll(updatable)}
    >
      {busy ? (
        'Updating…'
      ) : (
        <span className="inline-flex items-center gap-1.5">
          Update all
          <Count value={updatable.length} />
        </span>
      )}
    </Button>
  );
}
