'use client';

import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  CustomizeSearchRow,
  CustomizeTypeTabs,
  customizeDiscoveryDescription,
  customizeTabOffersUpdateFilter,
  effectiveInstalledStatusFilter,
  type CustomizeUpdateKind,
  type InstalledStatusSnapshot,
} from '@canopy/ui-app/capability';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';
import { MarketplaceSourceAddDialog } from '@canopy/ui-app/marketplace-sources';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type JSX,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import {
  CUSTOMIZE_SECTION_SUBTITLE,
  PageHeader,
  PluginsAddCustomMenu,
} from '@canopy/ui-shared/components';
import {
  DEFAULT_PIPELINE_FILTERS,
  parseInstalledStatusFilter,
  type InstalledStatusFilterValue,
  type MarketplaceTypeTab,
  type MarketplaceTypeTabId,
  type PipelineFilterValues,
  type PluginsDiscoverySectionId,
} from '@canopy/ui-shared/lib';
import { useRouter, useSearchParams } from 'next/navigation';
import type { MarketplaceCatalogView } from '@/lib/marketplace/catalog-contract';
import {
  marketplaceListPath,
  type MarketplaceTab,
} from '@/lib/marketplace/marketplace-params';
import {
  marketplaceTabForFilter,
  marketplaceTabPath,
  marketplaceSourceDetailPath,
  marketplaceSourcesPath,
} from './marketplace-tabs';
import { useInstalledStatusSnapshotSlot } from './installed-status-snapshot';
import { useMarketplaceUrlSearch } from './use-marketplace-url-search';

type Setter<T> = Dispatch<SetStateAction<T>>;

/**
 * What a visitor has done on the Marketplace: the tab, the searches, the open
 * category. It lives above the page's data regions (CAN-3751), so the lists
 * filling in when their data arrives never reset any of it.
 */
interface CollectionCreateAction {
  scopeKey: string;
  onCreate: () => void;
}

export interface MarketplaceUi {
  readonly collectionCreateAction?: CollectionCreateAction | null;
  readonly setCollectionCreateAction?: Setter<CollectionCreateAction | null>;
  readonly filter: MarketplaceTypeTabId;
  readonly setFilter: Setter<MarketplaceTypeTabId>;
  /**
   * The text in the search box. With a server catalog it drives `?q=` and may
   * be ahead of the query the server rendered.
   */
  readonly query: string;
  readonly setQuery: (value: string) => void;
  /** A server catalog lists and pages each kind, so a tab is a route. */
  readonly routed: boolean;
  /** The tab the route rendered, which the catalog's pages belong to. */
  readonly servedTab: MarketplaceTab;
  /**
   * Whether this is Marketplace discovery rather than the Pipelines home, so
   * the Pipelines tab's search and pages stay in discovery.
   */
  readonly discover: boolean;
  readonly categoryQuery: string;
  readonly setCategoryQuery: Setter<string>;
  readonly browseSectionId: PluginsDiscoverySectionId | null;
  readonly setBrowseSectionId: Setter<PluginsDiscoverySectionId | null>;
  /**
   * The pipeline filters of the list on screen. Marketplace discovery and the
   * Pipelines home each keep their own, so a Source the home cannot list
   * (Curated) never carries over and hides owned pipelines.
   */
  readonly pipelineFilterValues: PipelineFilterValues;
  readonly setPipelineFilterValues: Setter<PipelineFilterValues>;
  readonly addCustomMcpOpen: boolean;
  readonly setAddCustomMcpOpen: Setter<boolean>;
  /** Reported by the lists: the shared agents list said it is not offered. */
  readonly agentsUnavailable: boolean;
  readonly setAgentsUnavailable: Setter<boolean>;
  readonly installedStatusFilter: InstalledStatusFilterValue | undefined;
  /**
   * `?installed=` seeds it per route, and a change replaces the history
   * entry's `?installed=`, so Back/Forward return to the chosen status.
   */
  readonly setInstalledStatusFilter: (
    status: InstalledStatusFilterValue | null,
  ) => void;
  /** Clears it without touching the URL, before a push to another tab. */
  readonly resetInstalledStatusFilter: () => void;
  /** The section's, so a detail route and Back keep filtered rows. */
  readonly installedStatusSnapshot: InstalledStatusSnapshot;
  readonly setInstalledStatusSnapshot: (
    snapshot: InstalledStatusSnapshot,
  ) => void;
  readonly installedExpanded: boolean;
  readonly setInstalledExpanded: (expanded: boolean) => void;
  readonly focusInstalled: boolean;
  readonly settleInstalledFocus: () => void;
  readonly searchRef: RefObject<HTMLInputElement | null>;
}

/**
 * The Portal updates collections only: one value for the Updates section and
 * the Update available filter offer, so they cannot drift (CAN-5309).
 */
export const REMOTE_CONTROL_SUPPORTED_UPDATE_KINDS: readonly CustomizeUpdateKind[] =
  ['collection'];

function installedStatusRequestKey(
  initialFilter: MarketplaceTypeTabId,
  status: InstalledStatusFilterValue | null,
  installed: boolean,
): string {
  return `${initialFilter}|${status ?? ''}|${installed}`;
}

export function useMarketplaceUiState(
  initialFilter: MarketplaceTypeTabId,
  catalog: MarketplaceCatalogView | null = null,
  pipelinesHome = false,
): MarketplaceUi {
  const searchParams = useSearchParams();
  // Unknown `?installed=` values are ignored.
  const requestedStatus =
    parseInstalledStatusFilter(searchParams.get('installed')) ?? null;
  const sectionInstalled = searchParams.get('section') === 'installed';
  const requestedInstalled = requestedStatus !== null || sectionInstalled;
  const installedRequestKey = installedStatusRequestKey(
    initialFilter,
    requestedStatus,
    requestedInstalled,
  );
  const [installedNavigation, setInstalledNavigation] = useState<{
    readonly key: string;
    readonly status: InstalledStatusFilterValue | null;
    readonly expanded: boolean;
    readonly focus: boolean;
    /** Request keys of `?installed=` writes the router has not caught up to. */
    readonly written: readonly string[];
  }>({
    key: installedRequestKey,
    status: requestedStatus,
    expanded: requestedInstalled,
    focus: requestedInstalled,
    written: [],
  });
  if (installedNavigation.key !== installedRequestKey) {
    // The router catches up to a URL written here a transition later; that
    // is not a navigation, so it keeps the choice and moves no focus.
    const caughtUp = installedNavigation.written.indexOf(installedRequestKey);
    setInstalledNavigation(
      caughtUp >= 0
        ? {
            ...installedNavigation,
            key: installedRequestKey,
            written: installedNavigation.written.slice(caughtUp + 1),
          }
        : {
            key: installedRequestKey,
            status: requestedStatus,
            expanded: requestedInstalled,
            focus: requestedInstalled,
            written: [],
          },
    );
  }
  // Back/Forward is a navigation: writes the router had not reached belong
  // to the entry being left, so none of them may pass as a catch-up.
  useEffect(() => {
    const onPopState = (): void =>
      setInstalledNavigation((previous) =>
        previous.written.length === 0 ? previous : { ...previous, written: [] },
      );
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const discover = !pipelinesHome;
  const [filter, setFilter] = useState(initialFilter);
  // The route owns the tab once it changes underneath this state (Back,
  // Forward, a tab navigation's own server render).
  const [previousInitialFilter, setPreviousInitialFilter] =
    useState(initialFilter);
  if (previousInitialFilter !== initialFilter) {
    setPreviousInitialFilter(initialFilter);
    setFilter(initialFilter);
  }
  const [localQuery, setLocalQuery] = useState('');
  const servedTab: MarketplaceTab = pipelinesHome
    ? 'pipelines'
    : marketplaceTabForFilter(initialFilter);
  // A search typed right after a tab click must land on that tab, not on the
  // one whose server render is still on screen.
  const searchTab: MarketplaceTab = pipelinesHome
    ? 'pipelines'
    : marketplaceTabForFilter(filter);
  const urlSearch = useMarketplaceUrlSearch({
    query: catalog?.paging.query ?? '',
    hrefForQuery: useCallback(
      (value: string): string => {
        const current =
          typeof window === 'undefined'
            ? new URLSearchParams()
            : new URLSearchParams(window.location.search);
        const path = marketplaceListPath(searchTab, value, 1, {
          discover,
          ownership:
            current.get('ownership') === 'shared-by-me'
              ? 'shared-by-me'
              : undefined,
        });
        // A search keeps the Installed status filter (CAN-4838).
        const installed = current.get('installed');
        if (installed === null) return path;
        const [pathname, search = ''] = path.split('?');
        const params = new URLSearchParams(search);
        params.set('installed', installed);
        return `${pathname}?${params.toString()}`;
      },
      [searchTab, discover],
    ),
  });
  // With a server catalog the box drives `?q=`; the text still filters the
  // rows already on screen at once, before the server answers.
  const query = catalog ? urlSearch.input : localQuery;
  const setQuery = catalog ? urlSearch.setInput : setLocalQuery;
  const [categoryQuery, setCategoryQuery] = useState('');
  const [browseSectionId, setBrowseSectionId] =
    useState<PluginsDiscoverySectionId | null>(null);
  const [discoveryPipelineFilters, setDiscoveryPipelineFilters] =
    useState<PipelineFilterValues>(DEFAULT_PIPELINE_FILTERS);
  const [ownedPipelineFilters, setOwnedPipelineFilters] =
    useState<PipelineFilterValues>(DEFAULT_PIPELINE_FILTERS);
  const pipelineFilterValues = pipelinesHome
    ? ownedPipelineFilters
    : discoveryPipelineFilters;
  const setPipelineFilterValues = pipelinesHome
    ? setOwnedPipelineFilters
    : setDiscoveryPipelineFilters;
  const [addCustomMcpOpen, setAddCustomMcpOpen] = useState(false);
  const [collectionCreateAction, setCollectionCreateAction] =
    useState<CollectionCreateAction | null>(null);
  const [agentsUnavailable, setAgentsUnavailable] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [installedStatusSnapshot, setInstalledStatusSnapshot] =
    useInstalledStatusSnapshotSlot();
  return {
    filter,
    setFilter,
    query,
    setQuery,
    routed: catalog !== null,
    servedTab,
    discover,
    categoryQuery,
    setCategoryQuery,
    browseSectionId,
    setBrowseSectionId,
    pipelineFilterValues,
    setPipelineFilterValues,
    addCustomMcpOpen,
    setAddCustomMcpOpen,
    collectionCreateAction,
    setCollectionCreateAction,
    agentsUnavailable,
    setAgentsUnavailable,
    installedStatusFilter: installedNavigation.status ?? undefined,
    setInstalledStatusFilter: (status): void => {
      const url = new URL(window.location.href);
      if (status === null) url.searchParams.delete('installed');
      else url.searchParams.set('installed', status);
      const changed = url.href !== window.location.href;
      const written = installedStatusRequestKey(
        initialFilter,
        status,
        status !== null || sectionInstalled,
      );
      setInstalledNavigation((previous) => ({
        ...previous,
        status,
        // Each write the router has yet to reach; quick picks can each catch
        // up in their own transition.
        written: changed ? [...previous.written, written] : previous.written,
      }));
      // `null` state, not the router's: Next syncs `useSearchParams` only for
      // history writes that are not its own, and it keeps its internals.
      if (changed) window.history.replaceState(null, '', url);
    },
    resetInstalledStatusFilter: (): void =>
      setInstalledNavigation((previous) => ({
        ...previous,
        status: null,
        written: [],
      })),
    installedStatusSnapshot,
    setInstalledStatusSnapshot,
    installedExpanded: installedNavigation.expanded,
    setInstalledExpanded: (expanded): void =>
      setInstalledNavigation((previous) => ({ ...previous, expanded })),
    focusInstalled: installedNavigation.focus,
    settleInstalledFocus: (): void =>
      setInstalledNavigation((previous) => ({ ...previous, focus: false })),
    searchRef,
  };
}

const MarketplaceUiContext = createContext<MarketplaceUi | null>(null);

export const MarketplaceUiProvider = MarketplaceUiContext.Provider;

/** The page's Marketplace state, or this marketplace's own without a page. */
export function useMarketplaceUi(
  initialFilter: MarketplaceTypeTabId,
  catalog: MarketplaceCatalogView | null = null,
  pipelinesHome = false,
): MarketplaceUi {
  const own = useMarketplaceUiState(initialFilter, catalog, pipelinesHome);
  return useContext(MarketplaceUiContext) ?? own;
}

/**
 * The Customize section's title, search and type tabs. On the page it renders
 * outside the data regions; `status` and `notices` are the regions (or the
 * marketplace's own rows) shown between the title and the search.
 */
export function MarketplaceHeader({
  ui,
  tabs,
  activeFilter,
  canAddCustomServer,
  onAddMarketplace,
  marketplaceSourceAddEnabled = false,
  marketplacesViewAvailable = false,
  status,
  notices,
  onFilterChange,
}: {
  readonly ui: MarketplaceUi;
  readonly tabs: readonly MarketplaceTypeTab[];
  readonly activeFilter: MarketplaceTypeTabId;
  readonly canAddCustomServer: boolean;
  readonly onAddMarketplace?: () => void;
  readonly marketplaceSourceAddEnabled?: boolean;
  /** New Customize's Manage marketplaces… opens the Marketplaces view. */
  readonly marketplacesViewAvailable?: boolean;
  readonly status?: ReactNode;
  readonly notices?: ReactNode;
  readonly onFilterChange?: (filter: MarketplaceTypeTabId) => void;
}): JSX.Element {
  const router = useRouter();
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const client = useOptionalCanopyClient();
  const addClient =
    marketplaceSourceAddEnabled &&
    client?.capabilities.marketplaceSourceAdd === true &&
    client.marketplaceSources?.createAddSession
      ? client.marketplaceSources
      : null;
  const [add, setAdd] = useState({
    client: addClient,
    tab: activeFilter,
    query: ui.query,
    open: false,
  });
  const addCurrent =
    add.client === addClient &&
    add.tab === activeFilter &&
    add.query === ui.query;
  if (!addCurrent)
    setAdd({
      client: addClient,
      tab: activeFilter,
      query: ui.query,
      open: false,
    });
  const addOpen = addCurrent && add.open;
  const setAddOpen = (open: boolean): void =>
    setAdd({ client: addClient, tab: activeFilter, query: ui.query, open });
  const openAdd =
    onAddMarketplace ?? (addClient ? () => setAddOpen(true) : undefined);

  return (
    <>
      <div className="pb-6">
        <PageHeader
          inset="none"
          title={CUSTOMIZE_LABEL}
          wideDescription={discoveryEnabled}
          description={
            discoveryEnabled
              ? customizeDiscoveryDescription(activeFilter)
              : CUSTOMIZE_SECTION_SUBTITLE
          }
          actions={
            openAdd ||
            (ui.collectionCreateAction &&
              (activeFilter === 'all' || activeFilter === 'collection')) ||
            (canAddCustomServer &&
              (activeFilter === 'all' || activeFilter === 'app')) ? (
              <PluginsAddCustomMenu
                onAddMcpServer={
                  canAddCustomServer &&
                  (activeFilter === 'all' || activeFilter === 'app')
                    ? (): void => ui.setAddCustomMcpOpen(true)
                    : undefined
                }
                onAddMarketplace={openAdd}
                onCreateCollection={
                  activeFilter === 'all' || activeFilter === 'collection'
                    ? ui.collectionCreateAction?.onCreate
                    : undefined
                }
              />
            ) : undefined
          }
        />
        {status}
      </div>
      {notices}
      <div className="pt-6">
        <CustomizeTypeTabs
          tabs={tabs}
          value={activeFilter}
          onChange={(tab) => {
            ui.setFilter(tab);
            // The source list is its own route, whatever the catalog mode, and
            // has no catalog to filter locally when leaving it.
            const routedTab =
              ui.routed || tab === 'sources' || activeFilter === 'sources';
            // Each tab owns its filter, while the tabs share one history step.
            if (routedTab) ui.resetInstalledStatusFilter();
            else ui.setInstalledStatusFilter(null);
            onFilterChange?.(tab);
            setAddOpen(false);
            if (routedTab) router.replace(marketplaceTabPath(tab, ui.query));
          }}
        />
      </div>
      {/* The search sits under the tabs it searches within, as the page's
      toolbar. */}
      {activeFilter !== 'sources' && (
        <div className={discoveryEnabled ? 'pb-3 pt-4' : 'pt-4'}>
          <CustomizeSearchRow
            tab={activeFilter}
            search={{
              inputRef: ui.searchRef,
              value: ui.query,
              onChange: ui.setQuery,
              ariaLabel: 'Search all capabilities',
              clearAriaLabel: `Clear ${CUSTOMIZE_LABEL} search`,
              testId: 'plugins-search',
              clearTestId: 'plugins-search-clear',
            }}
            installedStatusFilter={
              effectiveInstalledStatusFilter(
                activeFilter,
                ui.installedStatusFilter,
                REMOTE_CONTROL_SUPPORTED_UPDATE_KINDS,
              ) ?? null
            }
            updateFilterAvailable={customizeTabOffersUpdateFilter(
              activeFilter,
              REMOTE_CONTROL_SUPPORTED_UPDATE_KINDS,
            )}
            onInstalledStatusFilterChange={ui.setInstalledStatusFilter}
            workflowFilters={{
              values: ui.pipelineFilterValues,
              onChange: ui.setPipelineFilterValues,
            }}
            // New Customize (CAN-6809). Portal has no harness setup, so Works
            // with offers no Add harness link here.
            discovery={
              marketplacesViewAvailable
                ? {
                    onManageMarketplaces: (): void =>
                      router.push(marketplaceSourcesPath(ui.query)),
                  }
                : {}
            }
          />
        </div>
      )}
      {addOpen && addClient && (
        <MarketplaceSourceAddDialog
          client={addClient}
          onClose={() => setAddOpen(false)}
          onComplete={(result, isCurrent) => {
            if (!isCurrent()) return;
            setAddOpen(false);
            router.push(marketplaceSourceDetailPath(result.sourceId));
          }}
        />
      )}
    </>
  );
}
