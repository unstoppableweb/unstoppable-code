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
  /** The host's existing pairing or sign-in control, when one applies. */
  readonly action?: ReactNode;
}

/**
 * What an installed MCP row can do on this host. Each action resolves one
 * concrete target, or says why it cannot; a card with several connections
 * goes through its details instead of picking one here.
 */
export interface CustomizeMcpRowActions {
  /**
   * Resolves `'opened'` when it only opened the row's details (several
   * targets to pick from) instead of testing a connection.
   */
  readonly test: (entry: UnifiedPluginEntry) =>
    | { readonly available: false; readonly reason: string }
    | {
        readonly available: true;
        readonly target: McpTestTarget;
        /** The probe alone: its outcome is the result the row keeps. */
        readonly run: () => Promise<void>;
        /**
         * Re-reads the host's status after the probe. A failure is reported
         * through `onError` and never changes the kept result.
         */
        readonly refresh?: () => Promise<void>;
      }
    | {
        readonly available: true;
        readonly target: undefined;
        readonly run: () => Promise<'opened'>;
        readonly refresh?: undefined;
      };
  /**
   * Resolves `'cancelled'` when sign-in is cancelled. The host reports probe
   * dispatch via `onProbeStarted`, so cancellation or failure after dispatch
   * cannot restore an older result.
   */
  readonly connect: (
    entry: UnifiedPluginEntry,
  ) => HostAction<
    (onProbeStarted: () => void) => void | Promise<void | McpConnectCancelled>
  >;
  /** Only the exact target currently signing in; other rows remain gated. */
  readonly pending?: (
    entry: UnifiedPluginEntry,
  ) =>
    | { readonly authorizationUrl?: string; readonly onCancel: () => void }
    | undefined;
  readonly edit: (entry: UnifiedPluginEntry) => HostAction<() => void>;
  /**
   * Whether a row with several configurations can be reconnected from its
   * details: a connection test, or a picker for the configuration to test.
   * Omitted: it can. A row whose details can't shows no Reconnect.
   */
  readonly reconnectsInDetails?: (entry: UnifiedPluginEntry) => boolean;
  /**
   * Whether the details a row's Delete… opens can delete its device server.
   * Omitted: they can. A row whose details only remove its account
   * connections says Remove… instead; a disabled item opens nothing and
   * keeps Delete….
   */
  readonly removesDeviceServer?: (entry: UnifiedPluginEntry) => boolean;
  readonly formatTimestamp?: (iso: string) => string;
  /** A failed action or the status refresh after it. */
  readonly onError?: (message: string) => void;
}

/** What an installed MCP row shows, and what its menu says about Connect. */
interface McpRowPresentation {
  readonly connectLabel: string;
  readonly connectReason?: string;
  readonly node: ReactNode;
  readonly inlineAction?: ReactNode;
  /**
   * The attention sign-in the inline button runs, for New Customize's split
   * control (CAN-6813). Absent while a sign-in waits in the browser.
   */
  readonly signIn?: {
    readonly busy: boolean;
    readonly run: () => void;
  };
  readonly connectRun?: () => void;
  readonly cancelSignIn?: () => void;
  /** New Customize: "✕ Couldn't connect · Reconnect" on the status line. */
  readonly unreachable?: CustomizeRowFailure;
}

/** What a connect action resolves when the person cancelled before any probe. */
export type McpConnectCancelled = 'cancelled';

/** How often a row's "Connected · 2 min ago" re-reads its age. */
const MCP_RESULT_TICK_MS = 30_000;

/**
 * What a test ran against. `revision` is the host's token for the server's
 * saved configuration and the route its test takes (such as an inherited
 * auth default), so a result kept for one endpoint is not shown after either
 * changes.
 */
export interface McpTestTarget {
  readonly serverId: string;
  readonly configId: string | undefined;
  readonly revision: string;
}

/** A test the person started on a row: running, or finished at a time. */

type McpUserTest = { readonly target: McpTestTarget } & (
  | {
      readonly phase: 'checking';
      /** Started from the row's Reconnect chip, which stays mounted. */
      readonly viaRetry: boolean;
    }
  | {
      readonly phase: 'done';
      readonly at: number;
      readonly result: 'connected' | 'failed';
      /**
       * The failure is main's refusal to test a server with no configuration:
       * nothing was probed, so the row offers no Reconnect.
       */
      readonly needsConfig?: true;
    }
);

/**
 * A Test's Checking… or kept result on the row's status line. Beside Sign in
 * the result may shrink and clip so the Sign in control (shrink-0) stays whole
 * on a narrow row; without Sign in, or with no result, the wrapper generates
 * no box, so the line lays out as if it were absent.
 *
 * The tree is the same in every case, so React keeps the result's
 * role="status" element from Checking… to the result (the change is
 * announced), and keeps the focused Sign in button while the result beside it
 * comes and goes.
 */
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

/** The longest New Customize's first-load spinner waits for the reads. */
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
  /** Catalog-wide loading; renders the shared list skeleton. */
  readonly loading?: boolean;
  readonly ownershipAvailable?: boolean;
  /** Kinds whose Updates the host surfaces. Omitted: no Updates section. */
  readonly supportedUpdateKinds?: readonly CustomizeUpdateKind[];
  readonly pipelineFilters?: PipelineFilterValues;
  readonly pipelineCategory?: string | null;
  readonly suggestedNames?: readonly string[];
  readonly agentsAvailable?: boolean;
  readonly projectTemplatesAvailable?: boolean;
  /** Changes when the surrounding context (project, organization) does. */
  readonly contextKey?: string;
  /**
   * New Customize (CAN-6811): the harness whose copy an integration row
   * shows and installs. Claude Code when the host cannot read it.
   */
  readonly defaultHarness?: CustomizeDefaultHarness;

  readonly selectedEntryId?: string | null;
  readonly onSelectEntry: (entry: UnifiedPluginEntry) => void;
  readonly hrefForEntry?: (entry: UnifiedPluginEntry) => string | undefined;
  readonly onAddEntry?: (entry: UnifiedPluginEntry) => void;
  readonly onConnectEntry?: (entry: UnifiedPluginEntry) => void;
  /**
   * New Customize (CAN-6815): stage one harness that refused an MCP server
   * again. Hosts that cannot leave it out, and rows only say why.
   */
  readonly onRetryHarnessInstall?: CustomizeInstalledRowProps['onRetryHarnessInstall'];
  readonly onOpenEntryId?: (entryId: string) => void;
  readonly entryShareStates?: MarketplaceEntryShareStates;
  /** Plugin shares eligible for Shared by me on the MCP servers tab. */
  readonly mcpSharedEntryIds?: ReadonlySet<string>;
  readonly entryStatus?: PluginsEntryStatusBinding & {
    /** Opt in to current-row eligibility and optional read-only recovery. */
    readonly statusRetry?: { readonly refresh?: () => void };
    /** Opt in to retaining a submitted outcome without authorizing a retry. */
    readonly removalOutcome?: {
      /** Identity changes when this target's outcome no longer belongs here. */
      readonly scopeFor: (target: InstalledItemUninstallTarget) => object;
      /** Exact targets that can be confirmed now; dispatch rechecks authority. */
      readonly canConfirm: (target: InstalledItemUninstallTarget) => boolean;
    };
    /**
     * The host's installed-item snapshot, so a row's confirmation lists the
     * linked copies its uninstall removes, as the detail page does
     * (`entryRemovalPlan`, CAN-9864). Without it the row lists none and sends
     * none.
     */
    readonly snapshot?: InstalledItemSnapshotState;
    /** Shows a warning that outlives the closed confirmation, as a toast. */
    readonly onWarning?: (message: string) => void;
  };
  /**
   * Narrows Installed; ignored on tabs whose rows carry no status, and
   * `update-available` on tabs that do not offer it.
   */
  readonly installedStatusFilter?: InstalledStatusFilterValue;
  readonly installedStatusInventory?: CustomizeInventoryState;
  /**
   * Host-held membership snapshot. Without it the list keeps its own, which
   * an entry detail page discards by unmounting the list.
   */
  readonly installedStatusSnapshot?: InstalledStatusSnapshot;
  readonly onInstalledStatusSnapshotChange?: (
    snapshot: InstalledStatusSnapshot,
  ) => void;
  readonly installedExpanded?: boolean;
  readonly onInstalledExpandedChange?: (expanded: boolean) => void;
  readonly onShareEntry?: (entry: UnifiedPluginEntry) => void;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
  /** Opens a Browse group's full category page. */
  readonly onExpandBrowseGroup?: (groupId: string) => void;
  /** Browse heading controls, such as the Workflows pipeline filters. */
  readonly browseActions?: ReactNode;
  readonly installedActions?: ReactNode;
  readonly onCreateCollection?: () => void;
  readonly onEditCollection?: (entry: UnifiedPluginEntry) => void;
  readonly onDuplicateCollection?: (entry: UnifiedPluginEntry) => void;
  readonly collectionUpdateSummaries?: ReadonlyMap<string, string>;
  /** A surfaced update can be read-only without disabling other kinds. */
  readonly updateDisabledReason?: (
    entry: UnifiedPluginEntry,
  ) => string | undefined;

  readonly installedUnavailable?: CustomizeInstalledUnavailableCopy;
  readonly onRetryInventory?: () => void;

  /** Performs one update; rejects on failure. Hosts refresh in `onUpdatesSettled`. */
  readonly onUpdateEntry?: (entry: UnifiedPluginEntry) => Promise<void>;
  readonly onUpdateFailures?: (
    failures: readonly CustomizeUpdateFailure[],
  ) => void;
  readonly onUpdatesSettled?: () => void;

  /**
   * Opens a custom skill's editor. Edit is enabled only when the host also
   * reports `customSkillEdit`; otherwise it shows disabled with a reason.
   */
  readonly onEditEntry?: (entry: UnifiedPluginEntry) => void;
  /** Extension slots for sibling features; nothing renders when omitted. */
  readonly renderStatus?: (entry: UnifiedPluginEntry) => ReactNode;
  readonly renderSharedActions?: (
    entry: UnifiedPluginEntry,
    renderRow: (item: CustomizeRowMenuItem) => ReactNode,
  ) => ReactNode;
  /**
   * Run, on/off, Run now, Edit, View runs and Delete… on workflow rows
   * (CAN-4845). Omitted, workflow rows show no controls of their own.
   */
  readonly workflowActions?: CustomizeWorkflowActions;
  /** Health, one inline action and the full menu on installed MCP rows. */
  readonly mcpRowActions?: CustomizeMcpRowActions;

  /** Creation-oriented state for a genuinely empty, unfiltered tab. */
  readonly emptyState?: ReactNode;
  readonly emptyMessage?: string;
  readonly searchEmptyMessage?: string;
  /**
   * Clears the query: the search empty state's one action. Omitted, that
   * state has no action.
   */
  readonly onClearSearch?: () => void;

  /**
   * One-shot scroll target, honored once data settles. `recommended` is
   * All's "Recommended by" section, revealed once its own read lands.
   */
  readonly focusSection?: CustomizeSectionId | 'recommended' | null;
  /** True while the data that decides the focus target is still loading. */
  readonly focusPending?: boolean;
  readonly onFocusSectionSettled?: () => void;
  /**
   * True while a host read that adds installed rows outside
   * `installedInventory` (the web's account MCP connections) is on its way.
   * Only New Customize's first-load spinner waits on it.
   */
  readonly installedRowsPending?: boolean;
  /**
   * What follows the list (the web's Show more and pages). New Customize
   * holds it back with the list behind the first-load spinner.
   */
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
  /** Captured when the item is chosen; the backend stays the guard. */
  readonly target: InstalledItemUninstallTarget;
  readonly description?: string;
  /** The host's `removalScope` when it opened; another scope never confirms it. */
  readonly scope: string | undefined;
  readonly outcomeScope?: object;
  /**
   * Captured with the target: the copies the confirmation lists are the
   * `companions` its Confirm sends, even if the snapshot changes meanwhile.
   * Main removes only those still linked to the item (CAN-9832).
   */
  readonly plan: InstalledItemRemovalPlan;
}

/**
 * A failed status change, named by where it was going: Active turns on,
 * Disabled turns off, and Available is neither. The retry repeats the
 * change, so it names the direction too.
 */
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

/** Why an MCP row's Delete is off; loading or unknown states give no reason. */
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

/** When the first-load spinner on screen began, shared by the spinners. */
interface FirstLoadClock {
  /** How long the spinner on screen has waited; 0 with none mounted. */
  readonly elapsed: () => number;
  /** Counts a mounted spinner; returns its release. */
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
        // A spinner mounted in the same commit keeps the start time.
        if (holders === 0)
          reset = setTimeout(() => {
            startedAt = null;
          }, 0);
      };
    },
  };
}

const FirstLoadClockContext = createContext<FirstLoadClock | null>(null);

/**
 * Lets a first-load spinner that replaces another one (the web's first-screen
 * placeholder handing over to the list) carry on from it: it waits out only
 * the rest of the delay, so the spinner never blinks off between them.
 */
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

/**
 * New Customize's first-load placeholder: one centered spinner in place of
 * the whole list. A host that renders its own placeholder before the list
 * mounts (the web's first-screen region) shows this one too.
 */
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

/**
 * What an empty list says past the deadline while a first read is still
 * pending: the host's empty state would claim there is nothing yet.
 */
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
  /** A first read New Customize waits on is still on its way. */
  readonly readsPending: boolean;
  readonly deadlinePassed: boolean;
  /** The spinner shows in place of the list and what follows it. */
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
  // Only the first inventory read holds; `installedRowsPending` is read live.
  const inventoryLoading =
    loading || installedInventory === 'loading' || focusPending;
  const [inventoryLoaded, setInventoryLoaded] = useState(false);
  if (!inventoryLoading && !inventoryLoaded) setInventoryLoaded(true);
  // The status read holds only tabs that show statuses, so it keeps its own
  // first-read latch: a tab without them can't use up a status tab's hold.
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
  // One deadline per mount, armed by the first hold and kept across tabs.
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

/**
 * The Customize page body shared by desktop and web: Updates, Installed,
 * Shared by me and Browse, in that order. Hosts supply reads and actions.
 */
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

/** Reports, while it is mounted, that what it sits beside is on screen. */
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
  // Default-deny: a host without a client provider (the Portal page) or one
  // that does not report the capability cannot edit skills (CAN-4844).
  const capabilities = useOptionalCanopyClient()?.capabilities;
  const canEditCustomSkill =
    capabilities !== undefined &&
    isFeatureSurfaceAvailable(capabilities, 'custom-skill-edit') &&
    onEditEntry !== undefined;
  // Expansion belongs to one tab/context/search mode; changing any resets it,
  // while inventory refreshes leave an expanded list expanded.
  const expansionScope = `${tab}|${contextKey}|${searchActive ? 'search' : 'browse'}`;
  const [expansion, setExpansion] = useState({
    scope: expansionScope,
    expanded: false,
  });
  if (expansion.scope !== expansionScope) {
    // Adjusting state during render resets before the stale value paints.
    setExpansion({ scope: expansionScope, expanded: false });
  }
  // Installed, Recommended and Available each show one whole list; only the
  // Workflows view keeps its sections and their previews.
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

  // New Customize's funnel and pills narrow the list; its item-status pill
  // uses the host's Installed status filter. Off, both read as before.
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  // New Customize keeps the Workflows filters in the one filter menu and
  // drops the separate refresh, so the old filter row never shows (Sergii's
  // QA). Flag off keeps it.
  const browseActions = discoveryEnabled ? undefined : hostBrowseActions;
  const { filters: currentDiscoveryFilters, setFilters: setDiscoveryFilters } =
    useCustomizeDiscoveryFilters();
  // The tab is the model's installed-or-not filter.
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
  // Shared with me (CAN-6810): the toggle narrows the list, and the counter
  // reads every share from others, whatever the tab.
  const { active: sharedWithMeActive, setActive: setSharedWithMeActive } =
    useCustomizeSharedWithMe();
  const sharedWithMeOnly = discoveryEnabled && sharedWithMeActive;
  // The counter counts only kinds this host lists. Entries may be a search
  // result or one page of shares; the provider's registry only adds them.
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
  // New Customize's Status pill sets Active, Available or Disabled through
  // this same filter; Update available has no pill, so a stored one is ignored.
  const statusFilter =
    discoveryEnabled && effectiveStatusFilter === 'update-available'
      ? undefined
      : effectiveStatusFilter;
  // Applying a status filter expands Installed: a filter that only changed a
  // hidden count would not be discoverable (CAN-4838).
  const [appliedFilter, setAppliedFilter] = useState(statusFilter);
  if (appliedFilter !== statusFilter) {
    setAppliedFilter(statusFilter);
    if (statusFilter !== undefined)
      setExpansion({ scope: expansionScope, expanded: true });
  }
  // Hosts that persist expansion hear about it whenever a status applies.
  const notifiedFilterRef = useRef(statusFilter);
  useEffect(() => {
    const previous = notifiedFilterRef.current;
    notifiedFilterRef.current = statusFilter;
    if (previous !== statusFilter && statusFilter !== undefined)
      onInstalledExpandedChange?.(true);
  }, [statusFilter, onInstalledExpandedChange]);
  // Membership is a snapshot: a row whose status changes while filtered keeps
  // its place until the filter, tab or context changes. The query is not part
  // of the key, so searching never reshuffles membership.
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
  // Same reference when nothing was pinned, so these updates converge.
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
  // Retire the held snapshot even before the new scope has ready rows.
  // Otherwise a quick A → B → A can restore A's old pinned membership.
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
        // Update available reads the entries alone, never the statuses.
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
  // The Installed tab's count: everything installed, whatever the search,
  // type or filters show right now.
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
  // A refresh puts the inventory back to loading for a moment; the last
  // count stays until the next one lands, so the tab does not blink. The
  // first count waits for every read, so the tab never counts up.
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
  // The tabbed page lists by name, and a search by relevance. From narrows
  // what the model listed; a section it empties goes away.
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

  // Analytics only (CAN-6806): no visible effect.
  const { trackPick } = useCustomizeResultsTelemetry({
    tab,
    query,
    filters: {
      installedStatusFilter: statusFilter,
      pipelineCategory,
      pipelineFilters,
    },
    model,
    // A search counts only once the reads finished or failed, never on the
    // deadline, so it cannot report a partial count.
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

  // New Customize (Sergii's QA): a failed status change shows on its own
  // tile, never in a page banner. Keyed by row id; a success clears it.
  // Failures belong to the authority that sent the command. Drop them in
  // the render that changes scope and ignore callbacks from earlier commits.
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
              // The same tile slot offers a read, not another status write.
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
                // Consume before dispatch so a second click before commit
                // cannot report a duplicate rejection as another failure.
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

  // Refs guard against double submission before React re-renders.
  const inFlight = useRef(new Set<string>());
  const batchRunningRef = useRef(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [batchRunning, setBatchRunning] = useState(false);
  // Sections the person folded, by id; the host keeps it for the visit.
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
  // The host recorded the failure the removal confirmation shows.
  const [removalRecorded, setRemovalRecorded] = useState(false);
  // A pending confirmation belongs to the host scope it was opened in. When
  // the host withdraws removal (web consent turned off) or moves to another
  // desktop or project, it stops rendering at once, and the effect drops it
  // so it cannot reappear by itself later. Hosts can keep an already-sent
  // outcome in the same scope without keeping its authority to confirm.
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
        // Sequential, continuing past individual failures.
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

  // One busy set per workflow row covers its switch, Run, Run now and
  // Delete…, so a second activation while one is in flight is a no-op.
  const workflowInFlight = useRef(new Set<string>());
  // Whether the delete confirmation is on screen. The page can stay mounted
  // yet render a loading or empty state instead of it, so this is set by the
  // confirmation itself rather than by this component being mounted.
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
    // Behind the settle spinner no section exists, so the request waits.
    if (
      !focusSection ||
      // The Recommended section spends it once its own read lands.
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
    // Absent or present, the intent is spent so a later render cannot scroll.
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

  // Preserve the bound callbacks when filtering leaves update membership unchanged.
  const updateIdKey = model.updateEntryIds.join('\0');
  const updateIds = useMemo(
    () => new Set(updateIdKey ? updateIdKey.split('\0') : []),
    [updateIdKey],
  );

  /**
   * What Connect signs in to: the row itself when it needs sign-in, or for a
   * plugin standing in for bundled servers that wait for sign-in, the first
   * such server, so its chip and menu start that server's own sign-in. Any
   * other row with pending sign-ins (an integration card with one expired
   * connection beside a working one) connects itself.
   */
  const signInTarget = useCallback(
    function signInTarget(
      entry: UnifiedPluginEntry,
    ): UnifiedPluginEntry | undefined {
      // An integration row signs in to the hidden copy that needs it
      // (CAN-6811), never to its own healthy copy.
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
        // A server that keeps its own row prompts there, not here.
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

  // One pending action per row, shared by its inline button and its menu.
  const mcpRowInFlight = useRef(new Set<string>());
  const [mcpRowBusyIds, setMcpRowBusyIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  /** Runs a row action; true only when it finished without an error. */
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

  // New Customize: a Test connection the person started shows "Checking…" on
  // the row, then its result until they run another test or leave the page
  // (CAN-7363). In-session state only, never stored. Keeping the failed result
  // here prevents a previous Connected projection from flashing after a later
  // test fails while the host refresh catches up. Background checks never
  // touch the row.
  const [mcpUserTests, setMcpUserTests] = useState<
    ReadonlyMap<string, McpUserTest>
  >(new Map());
  // A slow clock for relative time, ticking only while a kept success still
  // matches its row's current target, the only case that shows an age.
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
                // Only a target with no configuration can be refused for that;
                // a configured server's probe error may merely carry the text.
                ...(target.configId === undefined &&
                isMcpNoConfigTestError(error)
                  ? { needsConfig: true }
                  : {}),
              }),
            );
            probeFailure = { error };
          }
          // Re-read after a failed probe too, and keep the probe's error when
          // the refresh also fails: the person asked for the probe. The host's
          // refresh reports its own failure before it rejects.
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
  // Rows whose Sign in, pressed beside a Test result, stays in that result's
  // slot until its action ends: clearing the result must not remount the
  // focused button in the row-level sign-in slot.
  const [mcpSignInHeld, setMcpSignInHeld] = useState<ReadonlySet<string>>(
    new Set(),
  );
  /**
   * Connect, Reconnect and Sign in replace a kept test result: the action's
   * own outcome (and the status refresh after it) is the row's truth now.
   * `holdSignIn`: started from the Sign in beside the result.
   */
  const runMcpConnectAction = useCallback(
    async (
      entry: UnifiedPluginEntry,
      action: (onProbeStarted: () => void) => unknown,
      holdSignIn = false,
    ): Promise<void> => {
      const previous = mcpUserTests.get(entry.id);
      // Set in the same batch as `forget` clears the result.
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
      // Only an action that ended before any probe started left the last test
      // result true: a cancelled sign-in, or an error before the probe. A
      // probe that ran and failed replaced it, and the refreshed health says so.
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
        // Restore it unless another action produced a newer result meanwhile.
        setMcpUserTests((current) =>
          current.has(entry.id)
            ? current
            : new Map(current).set(entry.id, previous),
        );
      // Released in the same synchronous block as the restore, so the
      // restored result and Sign in render together, in the same slot.
      if (holds)
        setMcpSignInHeld((current) => {
          const next = new Set(current);
          next.delete(entry.id);
          return next;
        });
    },
    [mcpUserTests, runMcpRowAction],
  );

  /** The plugin entry an MCP row came with, when the catalog still lists it. */
  const providerPluginOf = useCallback(
    function providerPluginOf(
      entry: UnifiedPluginEntry,
    ): UnifiedPluginEntry | undefined {
      const link = mcpEntryPluginLink(entry);
      return link && entries.find((candidate) => candidate.id === link.entryId);
    },
    [entries],
  );

  /** Opens a plugin in place when the host can, or selects its real entry. */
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
      // A search result has nothing of its own to open, share or remove.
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
                  // Re-read statuses after a failed probe too, and keep the
                  // probe's error when the refresh also fails.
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
      // A bundled skill follows its plugin: it is never updated, shared or
      // removed on its own (CAN-4844).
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
          // Delete for a device server, as its detail page and dialog say;
          // an account-only row, or one whose details can't delete the
          // device server, only removes the account its details pick.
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
          // The switch never flips locally; it re-renders from `entries`.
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

  // Only a ready, removable status with a target offers removal (CAN-4840).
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
          // The item is gone; a linked copy main kept stays installed as its
          // own item, said in the same fixed copy on every surface.
          if (outcome.ok && outcome.copiesNotRemoved !== undefined)
            entryStatus?.onWarning?.(copiesNotRemovedMessage(entry.name));
          if (
            removalOutcome !== undefined &&
            committedRemoval.current?.pending !== activeRemoval
          )
            return removalFallbackError(verb);
          // A rejection main recorded stays on the outcome's `cause`.
          setRemovalRecorded(
            !outcome.ok &&
              recordedErrorOf(Reflect.get(outcome, 'cause')) !== undefined,
          );
          // A deleted device server leaves nothing here to retry: close
          // once the page's notice takes it and offers Repair (CAN-7362).
          // Without one, as in remote windows, keep the retry below.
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
          // Proof and authorization can change during the command without
          // retiring this confirmation. Use the mounted host's refresh.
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
      // Dimming follows the live status, its plugin's for a bundled skill.
      const dimmingState = entryStatus?.states[statusEntryIdOf(entry)];
      // Real installed servers only: a server behind its plugin keeps the
      // plugin's flow, and a provider-managed one keeps its own wording.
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
              // New Customize: a disabled item shows no health line; its
              // Disabled state says enough (Sergii's QA, item 1).
              // New Customize's line 2 names a connection only when the person
              // must act or something is wrong (Sergii's QA): sign-in and
              // Couldn't connect. Not checked yet, Checking and Connected show
              // the publisher; the detail page keeps the full health.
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
              // A kept failed result is a failure whatever the cached health
              // says (it may still read Connected), so the row keeps its
              // Reconnect retry; the chip stands in for the result line.
              // Checking and Connected results replace it. A row asking for
              // sign-in keeps Sign in beside the result instead: its status
              // line would otherwise lose that action.
              const keptFailure =
                userTest?.phase === 'done' &&
                userTest.result === 'failed' &&
                model.tone !== 'attention';
              const cachedFailure =
                model.tone === 'destructive' && userTest === undefined;
              // A retry from the chip keeps the chip mounted, busy, so the
              // focused button survives the probe; a Test from the menu or
              // the detail page shows Checking… as before.
              const retryRunning =
                userTest?.phase === 'checking' &&
                userTest.viaRetry &&
                model.tone !== 'attention';
              const cachedDestructive = model.tone === 'destructive';
              const failureText = cachedDestructive
                ? model.text
                : "Couldn't connect";
              // Main refused the Test before probing (no configuration): a
              // Reconnect would rerun the same refusal, so the row says what to
              // add and offers no retry.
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
                          : // A Test rerun by design, not a sign-in: it is gated by
                            // Test eligibility alone and runs the menu Test's
                            // probe. Sign-in has its own Connect gate.
                            test.available && test.target !== undefined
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
              // Reserve inline actions for attention; routine tests live in
              // the menu so narrow grid rows keep their normal height.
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
              // Sign-in is needed but its action is unavailable (another
              // sign-in runs): the attention status and its reason replace
              // the old result, which would hide that sign-in is required.
              const keptResultShown =
                userTest?.phase === 'done' &&
                !pending?.authorizationUrl &&
                showUserTestResult &&
                !(attention && signInAction === undefined);
              // Checking… and the kept result share one slot, so the
              // role="status" element stays from one to the other.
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
              // The probe's own outcome stays visible beside a stale cached
              // sign-in prompt; Sign in remains available next to it. A Sign
              // in pressed there stays in this slot while its action runs,
              // so clearing the result does not remount the focused button.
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
                // Keep Sign in beside the result in the health node.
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
                      // One line: spinner, "Signing in…" link and cancel.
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
                  // New Customize's split control runs it (CAN-6813).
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
      // A row with a connection badge already shows its one status; a
      // read-only Unavailable beside "Connected" would contradict it. The
      // section's unavailable notice explains the missing desktop (CAN-4261).
      // A never-checked connection shows no badge, so it keeps the status.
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
      // An MCP row a plugin provides opens that plugin, where it connects.
      const providerPlugin = providerPluginOf(entry);
      const missingProvider =
        mcpEntryPluginLink(entry) !== undefined && providerPlugin === undefined;
      const mcpMenu = mcpConnection ? (mcpHealth ?? {}) : undefined;
      // New Customize (CAN-6813): one split control for the row's state, its
      // caret holding the row's existing actions.
      // New Customize (Sergii's QA, items 4 and 5): sign-in and updates are
      // said on the row's own lines, never in its split control.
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
          // Type is a filter on the tabbed page, not a label on every row.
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
              // Keep Open plugin short; Installed via <plugin> is in the subtitle.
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
          // Dimming follows the live status, not the filter snapshot.
          dimmed={
            section.id === 'installed' &&
            dimmingState?.kind === 'ready' &&
            dimmingState.item.status === 'disabled'
          }
          skillMatch={model.skillMatches.get(entry.id)}
          // The curated catalog's editorial pick (CAN-7856); platform
          // sign-in (`accountProxyMcp`) no longer stands in for it.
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
        {/* New Customize says this under the page title instead. */}
        {!discoveryEnabled &&
          customizeTabHasInstalledStatuses(tab) &&
          state === 'ready' &&
          // Rows carry no status control when the host cannot read statuses.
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
        {/* The notice covers this device only; account rows may still come. */}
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
  // The connector's own catalog entry, whose page a recommendation card opens.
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
  // Both draw the same cards in the same grid (CAN-10195).
  const recommendedShown = modal && mode === 'recommended';
  // New Customize shows one centered spinner while the first reads are
  // pending, so the page appears whole; past the deadline it renders what has
  // arrived, never the skeleton. Recommendations don't wait for the list:
  // they read and show on their own above it (CAN-10195).
  // Recommended is its own tab: what the organization or a project suggests
  // (CAN-9875). They read on their own, so the tab never waits for the list.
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
        {/* Shows only while the section above draws nothing. */}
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
            // New Customize's All leaves out workflows, so a share may exist
            // that no tab here lists: never claim nothing was shared at all.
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
          // Past the deadline (the hold returned above until then).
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
          // New Customize lists can run long, so Installed and Browse fold.
          // A search shows everything, so nothing hides a result.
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
            // An unread inventory is unknown, not zero.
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
                    // Only updates that finish when they apply (skills) run
                    // in a batch; an automation's opens its wizard instead.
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
          // The Customize search design (CAN-6812): every result is a plugin a
          // skill matched, so say where the skills went.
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

/**
 * New Customize's bulk update (Sergii's QA, item 5): a compact secondary
 * button styled like "Add collection", "Update all" with a plain count, on
 * the Installed heading. It batches the skills this Installed list shows, so
 * it appears on tabs that list skills and only while they can update now. It
 * reuses each row's existing update.
 */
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
