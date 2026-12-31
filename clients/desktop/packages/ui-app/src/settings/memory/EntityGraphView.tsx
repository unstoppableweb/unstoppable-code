'use client';

import {
  MemoryGraphLegend,
  MemoryGraphSwatch,
} from '@canopy/ui-shared/components';

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type JSX,
} from 'react';
import {
  Stack,
  Button,
  CenteredLoadingSpinner,
  CopyDetailsButton,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorBanner,
  ErrorState,
  Heading,
  Notice,
  SearchEmptyState,
} from '@canopy/ui-shared/components';
import { RefreshCw } from '@canopy/ui-shared/icons/AppIcons';
import type {
  ExplorerEntityGraph,
  ExplorerFactDetail,
  ExplorerGraphNode,
  ExplorerRetrievalPreview,
} from '@canopy/protocol/settings/organization-memory';
import { withPrivacyClass } from '../account/privacy-class';
import { SETTINGS_LOAD_ERROR_COPY } from '../errors';
import {
  useSettingsClient,
  useSettingsPathname,
  useSettingsPrivacy,
  useSettingsRouter,
  useSettingsSearchParams,
} from '../host';
import { fetchMemoryFactsBatch, fetchMemoryGraph } from './api';
import {
  ENTITY_KIND_COLOR_VARIABLES,
  type EntityGraphKind,
} from './entity-graph-palette';
import { FactCard } from './FactCard';
import { FactCardsSkeleton } from './FactCardsSkeleton';
import {
  EntityGraphFilterCard,
  GRAPH_AREA_HEIGHT,
  GraphAreaLoading,
} from './memory-controls';
import { GraphRetrievalPanel } from './GraphRetrievalPanel';
import { useMemoryErrorCopy } from './memory-error-copy';
import {
  countHiddenHighlightEntities,
  deriveRetrievalHighlight,
  entityGraphCacheKey,
  entityGraphFilterSearch,
  hasActiveEntityGraphFilters,
  parseEntityGraphFilters,
  sameEntityGraphFilters,
  sameIdSet,
  type EntityGraphFilters,
  type EntityGraphLiveness,
} from './graph-helpers';
import type { SettingsFailure } from '../errors';
import { Surface } from '@canopy/ui-shared/components';

const MAX_SELECTED_FACTS = 25;

const ENTITY_GRAPH_LEGEND: readonly {
  readonly kind: EntityGraphKind;
  readonly label: string;
}[] = [
  { kind: 'service', label: 'Service' },
  { kind: 'code', label: 'Code' },
  { kind: 'tool', label: 'Tool' },
];

const EntityForceGraph = lazy(() =>
  import('./EntityForceGraph').then((mod) => ({
    default: mod.EntityForceGraph,
  })),
);

function GraphLoading(): JSX.Element {
  return (
    <div className="flex h-full p-3">
      <DelayedLoadingPlaceholder>
        <CenteredLoadingSpinner />
      </DelayedLoadingPlaceholder>
    </div>
  );
}

function subscribeToNothing(): () => void {
  return () => undefined;
}

function useIsClient(): boolean {
  return useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );
}

const graphCache = new Map<string, ExplorerEntityGraph>();

interface EntityGraphViewProps {
  orgId: string;
}

export function EntityGraphView({ orgId }: EntityGraphViewProps): JSX.Element {
  const client = useSettingsClient();
  const router = useSettingsRouter();
  const pathname = useSettingsPathname();
  const searchParams = useSettingsSearchParams();
  const { blockClassName } = useSettingsPrivacy();
  const isClient = useIsClient();
  const errorCopy = useMemoryErrorCopy();
  const [filters, setFilters] = useState<EntityGraphFilters>(() =>
    parseEntityGraphFilters(searchParams),
  );
  const [queryInput, setQueryInput] = useState(() => filters.q);
  const [graph, setGraph] = useState<ExplorerEntityGraph | null>(
    () => graphCache.get(entityGraphCacheKey(orgId, filters)) ?? null,
  );
  const [graphError, setGraphError] = useState<SettingsFailure | null>(null);
  const [retriedGraphError, setRetriedGraphError] = useState<string | null>(
    null,
  );
  const [graphLoading, setGraphLoading] = useState(() => graph === null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [selectionTitle, setSelectionTitle] = useState('Select a node or edge');
  const [selectedFactIds, setSelectedFactIds] = useState<string[]>([]);
  const [selectedFacts, setSelectedFacts] = useState<ExplorerFactDetail[]>([]);
  const [selectedFactsError, setSelectedFactsError] =
    useState<SettingsFailure | null>(null);
  const [selectedFactsRetry, setSelectedFactsRetry] = useState(0);
  const [preview, setPreview] = useState<ExplorerRetrievalPreview | null>(null);
  const graphRequestRef = useRef(0);
  const selectedFactIdsRef = useRef<string[]>([]);

  useEffect(() => {
    const requestId = graphRequestRef.current + 1;
    graphRequestRef.current = requestId;
    const key = entityGraphCacheKey(orgId, filters);
    const load = async (): Promise<void> => {
      const cached = graphCache.get(key);
      if (cached !== undefined) {
        setGraph(cached);
        setGraphError(null);
        setGraphLoading(false);
        setRetriedGraphError(null);
        return;
      }
      setGraphLoading(true);
      setGraphError(null);
      try {
        const payload = await fetchMemoryGraph(client, {
          organizationId: orgId,
          liveness: filters.liveness === 'live' ? undefined : filters.liveness,
          from: filters.from.length > 0 ? filters.from : undefined,
          to: filters.to.length > 0 ? filters.to : undefined,
          q: filters.q.length > 0 ? filters.q : undefined,
        });
        if (graphRequestRef.current !== requestId) return;
        graphCache.set(key, payload);
        setGraph(payload);
        setGraphError(null);
      } catch (caught) {
        if (graphRequestRef.current !== requestId) return;
        setGraphError(errorCopy.loadFailure(caught));
      } finally {
        if (graphRequestRef.current === requestId) {
          setGraphLoading(false);
          setRetriedGraphError(null);
        }
      }
    };
    void load();
  }, [client, errorCopy, orgId, filters, refreshVersion]);

  const applyFilters = useCallback(
    (next: EntityGraphFilters): void => {
      setFilters((current) =>
        sameEntityGraphFilters(current, next) ? current : next,
      );
      const params = new URLSearchParams(searchParams.toString());
      for (const name of ['liveness', 'from', 'to', 'q']) {
        params.delete(name);
      }
      for (const [name, value] of new URLSearchParams(
        entityGraphFilterSearch(next),
      )) {
        params.set(name, value);
      }
      const search = params.toString();
      router.replace(search.length > 0 ? `${pathname}?${search}` : pathname, {
        scroll: false,
      });
    },
    [pathname, router, searchParams],
  );

  const clearSelection = useCallback((): void => {
    setSelectionTitle('Select a node or edge');
    selectedFactIdsRef.current = [];
    setSelectedFactIds([]);
    setSelectedFacts([]);
    setSelectedFactsError(null);
  }, []);

  const handleRefresh = useCallback((): void => {
    graphCache.delete(entityGraphCacheKey(orgId, filters));
    clearSelection();
    setRefreshVersion((version) => version + 1);
  }, [orgId, filters, clearSelection]);

  const applySelection = useCallback(
    (title: string, factIds: readonly string[]): void => {
      setSelectionTitle(title);
      if (sameIdSet(selectedFactIdsRef.current, factIds)) {
        return;
      }
      selectedFactIdsRef.current = [...factIds];
      setSelectedFacts([]);
      setSelectedFactsError(null);
      setSelectedFactIds([...factIds]);
    },
    [],
  );

  const handleSelectNode = useCallback(
    (node: ExplorerGraphNode): void => {
      applySelection(
        `${node.canonicalName} · ${node.factCount} facts`,
        node.factIds,
      );
    },
    [applySelection],
  );

  const handleSelectEdge = useCallback(
    (sourceName: string, targetName: string, factIds: string[]): void => {
      applySelection(`${sourceName} ↔ ${targetName}`, factIds);
    },
    [applySelection],
  );

  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      const ids = selectedFactIds.slice(0, MAX_SELECTED_FACTS);
      try {
        const payload = await fetchMemoryFactsBatch(client, orgId, ids);
        if (cancelled) return;
        setSelectedFacts(payload.facts);
        if (payload.facts.length === 0) {
          setSelectedFactsError({ copy: "Couldn't load facts" });
        } else if (payload.facts.length < ids.length) {
          setSelectedFactsError({ copy: 'Some facts could not be loaded' });
        } else {
          setSelectedFactsError(null);
        }
      } catch (caught) {
        if (cancelled) return;
        setSelectedFactsError(errorCopy.loadFailure(caught));
      }
    };
    if (selectedFactIds.length > 0) {
      void load();
    }
    return (): void => {
      cancelled = true;
    };
  }, [client, errorCopy, orgId, selectedFactIds, selectedFactsRetry]);

  const retrySelectedFacts = useCallback((): void => {
    setSelectedFacts([]);
    setSelectedFactsError(null);
    setSelectedFactsRetry((attempt) => attempt + 1);
  }, []);

  const highlight = useMemo(
    () => (preview === null ? null : deriveRetrievalHighlight(preview)),
    [preview],
  );

  const hiddenEntityCount = useMemo(() => {
    if (highlight === null || graph === null) return 0;
    return countHiddenHighlightEntities(
      highlight,
      new Set(graph.nodes.map((node) => node.id)),
    );
  }, [highlight, graph]);

  const onLivenessChange = (value: string): void => {
    const liveness: EntityGraphLiveness =
      value === 'superseded' || value === 'all' ? value : 'live';
    applyFilters({ ...filters, liveness });
  };

  const submitQuery = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    applyFilters({ ...filters, q: queryInput.trim() });
  };

  const onQueryChange = (value: string): void => {
    setQueryInput(value);
    if (value.trim().length === 0 && filters.q.length > 0) {
      applyFilters({ ...filters, q: '' });
    }
  };

  const filtersActive = hasActiveEntityGraphFilters(filters);

  return (
    <Stack gap="group">
      <EntityGraphFilterCard
        query={queryInput}
        liveness={filters.liveness}
        from={filters.from}
        to={filters.to}
        filterDisabled={graphLoading || queryInput.trim() === filters.q}
        onQueryChange={onQueryChange}
        onSubmit={submitQuery}
        onLivenessChange={onLivenessChange}
        onFromChange={(from): void => applyFilters({ ...filters, from })}
        onToChange={(to): void => applyFilters({ ...filters, to })}
      />

      <GraphRetrievalPanel
        orgId={orgId}
        preview={preview}
        hiddenEntityCount={hiddenEntityCount}
        onPreview={setPreview}
      />

      {graph !== null && (
        <ErrorBanner
          errorSource="entity-graph"
          className=""
          error={graphError?.copy}
          details={graphError?.details}
          onRetry={handleRefresh}
        />
      )}

      {graph === null && graphLoading && retriedGraphError === null ? (
        <GraphAreaLoading />
      ) : graph === null ? (
        <div
          className={`flex ${GRAPH_AREA_HEIGHT} items-center justify-center`}
        >
          <ErrorState
            testId="memory-graph-load-failed"
            message={
              graphError?.copy ?? retriedGraphError ?? SETTINGS_LOAD_ERROR_COPY
            }
            retrying={graphLoading}
            onRetry={(): void => {
              setRetriedGraphError(
                graphError?.copy ?? SETTINGS_LOAD_ERROR_COPY,
              );
              handleRefresh();
            }}
          />
        </div>
      ) : graph.nodes.length === 0 ? (
        filtersActive ? (
          <SearchEmptyState title="No entities match the current filters. Adjust or clear them to see the graph." />
        ) : (
          <EmptyState
            title="No entities yet"
            subtitle="Run entity backfill to populate the organization graph."
            action={
              <Button
                size="compact"
                onClick={handleRefresh}
                disabled={graphLoading}
              >
                <RefreshCw size={14} />
                Refresh
              </Button>
            }
          />
        )
      ) : (
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(300px,24rem)]">
          <Surface variant="base" corner="16" className="overflow-hidden">
            <section className={`relative ${GRAPH_AREA_HEIGHT}`}>
              <MemoryGraphLegend>
                {ENTITY_GRAPH_LEGEND.map(({ kind, label }) => (
                  <span
                    key={kind}
                    className="inline-flex items-baseline gap-1.5"
                  >
                    <MemoryGraphSwatch
                      color={`var(${ENTITY_KIND_COLOR_VARIABLES[kind]})`}
                    />
                    {label}
                  </span>
                ))}
                {graph.truncated && (
                  <span className="fg-tertiary">
                    Truncated — showing the most connected activity
                  </span>
                )}
                <Button
                  size="compact"
                  onClick={handleRefresh}
                  disabled={graphLoading}
                  aria-label="Refresh graph"
                >
                  <RefreshCw
                    size={14}
                    className={graphLoading ? 'animate-spin' : ''}
                  />
                  Refresh
                </Button>
              </MemoryGraphLegend>
              <div
                className={withPrivacyClass('h-full w-full', blockClassName)}
              >
                {isClient ? (
                  <Suspense fallback={<GraphLoading />}>
                    <EntityForceGraph
                      graph={graph}
                      onSelectNode={handleSelectNode}
                      onSelectEdge={handleSelectEdge}
                      highlight={highlight}
                    />
                  </Suspense>
                ) : (
                  <GraphLoading />
                )}
              </div>
            </section>
          </Surface>
          <Surface variant="base" corner="16" className="overflow-hidden">
            <aside className={`${GRAPH_AREA_HEIGHT} overflow-y-auto p-4`}>
              <Heading level={2} variant="section">
                <span
                  className={blockClassName === '' ? undefined : blockClassName}
                >
                  {selectionTitle}
                </span>
              </Heading>
              {selectedFactIds.length === 0 ? (
                <p className="pt-2 text-s fg-secondary">
                  Click an entity or connection to inspect its facts. Drag to
                  rearrange, scroll to zoom, hover to highlight neighbors.
                </p>
              ) : selectedFactsError !== null && selectedFacts.length === 0 ? (
                <div className="pt-4 empty:hidden">
                  <ErrorBanner
                    errorSource="entity-graph-selected-facts"
                    className=""
                    error={selectedFactsError?.copy}
                    details={selectedFactsError?.details}
                    onRetry={retrySelectedFacts}
                  />
                </div>
              ) : selectedFacts.length === 0 ? (
                <div className="pt-4 empty:hidden">
                  <DelayedLoadingPlaceholder>
                    <FactCardsSkeleton layout="column" />
                  </DelayedLoadingPlaceholder>
                </div>
              ) : (
                <div className="pt-4 empty:hidden">
                  <Stack gap="item">
                    {selectedFactsError !== null && (
                      <Notice
                        intent="attention"
                        actions={
                          selectedFactsError.details !== undefined ? (
                            <CopyDetailsButton
                              details={selectedFactsError.details}
                            />
                          ) : undefined
                        }
                      >
                        {selectedFactsError.copy}
                      </Notice>
                    )}
                    {selectedFacts.map((fact) => (
                      <FactCard key={fact.id} fact={fact} />
                    ))}
                  </Stack>
                </div>
              )}
            </aside>
          </Surface>
        </div>
      )}
    </Stack>
  );
}
