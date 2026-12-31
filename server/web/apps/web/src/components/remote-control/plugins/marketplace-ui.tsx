'use client';

import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  CustomizeSearchRow,
  CustomizeModeTabs,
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
import { useBrand } from '@/components/brand-provider';

type Setter<T> = Dispatch<SetStateAction<T>>;

interface CollectionCreateAction {
  scopeKey: string;
  onCreate: () => void;
}

export interface MarketplaceUi {
  readonly collectionCreateAction?: CollectionCreateAction | null;
  readonly setCollectionCreateAction?: Setter<CollectionCreateAction | null>;
  readonly filter: MarketplaceTypeTabId;
  readonly setFilter: Setter<MarketplaceTypeTabId>;
  readonly query: string;
  readonly setQuery: (value: string) => void;
  readonly routed: boolean;
  readonly servedTab: MarketplaceTab;
  readonly discover: boolean;
  readonly categoryQuery: string;
  readonly setCategoryQuery: Setter<string>;
  readonly browseSectionId: PluginsDiscoverySectionId | null;
  readonly setBrowseSectionId: Setter<PluginsDiscoverySectionId | null>;
  readonly pipelineFilterValues: PipelineFilterValues;
  readonly setPipelineFilterValues: Setter<PipelineFilterValues>;
  readonly addCustomMcpOpen: boolean;
  readonly setAddCustomMcpOpen: Setter<boolean>;
  readonly agentsUnavailable: boolean;
  readonly setAgentsUnavailable: Setter<boolean>;
  readonly installedStatusFilter: InstalledStatusFilterValue | undefined;
  readonly setInstalledStatusFilter: (
    status: InstalledStatusFilterValue | null,
  ) => void;
  readonly resetInstalledStatusFilter: () => void;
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
    readonly written: readonly string[];
  }>({
    key: installedRequestKey,
    status: requestedStatus,
    expanded: requestedInstalled,
    focus: requestedInstalled,
    written: [],
  });
  if (installedNavigation.key !== installedRequestKey) {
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
        written: changed ? [...previous.written, written] : previous.written,
      }));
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

export function useMarketplaceUi(
  initialFilter: MarketplaceTypeTabId,
  catalog: MarketplaceCatalogView | null = null,
  pipelinesHome = false,
): MarketplaceUi {
  const own = useMarketplaceUiState(initialFilter, catalog, pipelinesHome);
  return useContext(MarketplaceUiContext) ?? own;
}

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
  readonly marketplacesViewAvailable?: boolean;
  readonly status?: ReactNode;
  readonly notices?: ReactNode;
  readonly onFilterChange?: (filter: MarketplaceTypeTabId) => void;
}): JSX.Element {
  const brand = useBrand();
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

  const selectTab = (tab: MarketplaceTypeTabId): void => {
    ui.setFilter(tab);
    const routedTab =
      ui.routed || tab === 'sources' || activeFilter === 'sources';
    if (routedTab) ui.resetInstalledStatusFilter();
    else ui.setInstalledStatusFilter(null);
    onFilterChange?.(tab);
    setAddOpen(false);
    if (routedTab) router.replace(marketplaceTabPath(tab, ui.query));
  };
  return (
    <>
      <div className="pb-6">
        <PageHeader
          inset="none"
          title={CUSTOMIZE_LABEL}
          description={
            discoveryEnabled ? undefined : CUSTOMIZE_SECTION_SUBTITLE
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
              />
            ) : undefined
          }
        />
        {status}
      </div>
      {notices}
      <div className="pt-6">
        <CustomizeModeTabs value={activeFilter} onChange={selectTab} />
      </div>
      {activeFilter !== 'sources' && (
        <div className={discoveryEnabled ? 'pb-3 pt-4' : 'pt-4'}>
          <CustomizeSearchRow
            tab={activeFilter}
            tabs={tabs}
            onTabChange={selectTab}
            search={{
              inputRef: ui.searchRef,
              value: ui.query,
              onChange: ui.setQuery,
              ariaLabel: `Search ${CUSTOMIZE_LABEL}`,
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
            onInstalledStatusFilterChange={ui.setInstalledStatusFilter}
            workflowFilters={{
              values: ui.pipelineFilterValues,
              onChange: ui.setPipelineFilterValues,
            }}
            discovery={{
              appName: brand.displayName,
              ...(marketplacesViewAvailable
                ? {
                    onManageMarketplaces: (): void =>
                      router.push(marketplaceSourcesPath(ui.query)),
                  }
                : {}),
            }}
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
