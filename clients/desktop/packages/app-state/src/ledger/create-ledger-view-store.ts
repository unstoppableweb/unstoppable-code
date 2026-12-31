import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type { LedgerClient } from '@canopy/app-core';
import type {
  LedgerActorLabel,
  LedgerEntriesSearchParams,
  LedgerEntriesSearchResult,
  LedgerEntrySearchItem,
} from '@canopy/protocol/canopy-core';
import type {
  LedgerViewChangedEvent,
  LedgerViewEntry,
  LedgerViewFilters,
  LedgerViewResult,
  LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import { ledgerViewScopeKey } from '@canopy/protocol/ledger-view';
import {
  normalizeQuery,
  problemOf,
  thrownResult,
  withActors,
  type LedgerViewProblem,
} from './ledger-view-results';
import {
  CLOSED_COMPOSER,
  EMPTY_LEDGER_VIEW_CORRECTIONS,
  IDLE_CHANGE,
  IDLE_OWNERS,
  createLedgerViewWriteSlice,
  defaultLedgerRequestKey,
  type LedgerViewWriteSlice,
} from './ledger-view-writes';

export const LEDGER_VIEW_PAGE_SIZE = 30;
const LEDGER_VIEW_REFRESH_LIMIT = 100;
const LEDGER_VIEW_REFRESH_EXTRA_REQUESTS = 5;

export type { LedgerViewProblem };

export interface LedgerViewSelectOptions {
  readonly keepDraft?: boolean;
}

export const DEFAULT_LEDGER_VIEW_FILTERS: LedgerViewFilters = {
  types: [],
  statuses: [],
  owner: 'anyone',
};

export interface LedgerViewListState {
  readonly status: 'idle' | 'loading' | 'ready' | 'problem';
  readonly generation: number;
  readonly entries: readonly LedgerEntrySearchItem[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly loadMoreProblem: LedgerViewProblem | null;
  readonly problem: LedgerViewProblem | null;
  readonly audienceChangePending: boolean;
  readonly settled: boolean;
}

export interface LedgerViewDetailState {
  readonly status: 'idle' | 'loading' | 'ready' | 'problem';
  readonly entryId: string | null;
  readonly view: LedgerViewEntry | null;
  readonly problem: LedgerViewProblem | null;
  readonly loadingMoreHistory: boolean;
}

export interface LedgerViewState extends LedgerViewWriteSlice {
  readonly scope: LedgerViewScope;
  readonly queryText: string;
  readonly filters: LedgerViewFilters;
  readonly list: LedgerViewListState;
  readonly selectedEntryId: string | null;
  readonly detail: LedgerViewDetailState;
  readonly actors: Readonly<Record<string, LedgerActorLabel>>;
  readonly scrollTop: number;
  readonly live: boolean;
  readonly newActivityCount: number;
  readonly liveHeld: boolean;
  readonly setLive: (on: boolean) => void;
  readonly holdLive: (held: boolean) => void;
  readonly showNewActivity: () => Promise<void>;
  readonly load: () => Promise<void>;
  readonly setQueryText: (text: string) => void;
  readonly setFilters: (filters: LedgerViewFilters) => Promise<void>;
  readonly loadMore: () => Promise<void>;
  readonly select: (
    entryId: string | null,
    options?: LedgerViewSelectOptions,
  ) => Promise<void>;
  readonly reloadDetail: () => Promise<void>;
  readonly loadMoreHistory: () => Promise<void>;
  readonly applyChanges: (event: LedgerViewChangedEvent) => void;
  readonly revalidate: () => Promise<void>;
  readonly reset: () => void;
  readonly setScrollTop: (scrollTop: number) => void;
}

export type LedgerViewStore = UseBoundStore<StoreApi<LedgerViewState>>;

const IDLE_LIST: LedgerViewListState = {
  status: 'idle',
  generation: 0,
  entries: [],
  nextCursor: null,
  hasMore: false,
  loadingMore: false,
  loadMoreProblem: null,
  problem: null,
  audienceChangePending: false,
  settled: false,
};

function isAudienceChangePending(result: LedgerEntriesSearchResult): boolean {
  return result.scopeSync?.audienceChangePending ?? false;
}

const IDLE_DETAIL: LedgerViewDetailState = {
  status: 'idle',
  entryId: null,
  view: null,
  problem: null,
  loadingMoreHistory: false,
};

export function ledgerViewSearchParams(
  queryText: string,
  filters: LedgerViewFilters,
  page: { readonly cursor?: string; readonly limit: number },
): LedgerEntriesSearchParams {
  const query = normalizeQuery(queryText);
  return {
    ...(query.length > 0 ? { query } : {}),
    ...(filters.types.length > 0 ? { types: [...filters.types] } : {}),
    ...(filters.statuses.length > 0 ? { statuses: [...filters.statuses] } : {}),
    ...(filters.owner === 'you' ? { owner: 'self' as const } : {}),
    ...(filters.rootChat === undefined || filters.rootChat === null
      ? {}
      : { rootChat: filters.rootChat }),
    sort: 'created_desc',
    limit: page.limit,
    ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
  };
}

function appendPage(
  entries: readonly LedgerEntrySearchItem[],
  page: readonly LedgerEntrySearchItem[],
): LedgerEntrySearchItem[] {
  const seen = new Set(entries.map((entry) => entry.entryId));
  return [...entries, ...page.filter((entry) => !seen.has(entry.entryId))];
}

export interface LedgerViewStoreOptions {
  readonly pageSize?: number;
  readonly newRequestKey?: () => string;
}

export function createLedgerViewStore(
  client: LedgerClient,
  scope: LedgerViewScope,
  options: LedgerViewStoreOptions = {},
): LedgerViewStore {
  const pageSize = options.pageSize ?? LEDGER_VIEW_PAGE_SIZE;
  const pendingActivity = new Set<string>();
  const ownEntries = new Set<string>();
  let listGeneration = 0;
  let detailGeneration = 0;
  let detailOutdated = false;
  let listTop: string | null = null;
  let refreshing: Promise<void> | null = null;
  let refreshQueued = false;

  return create<LedgerViewState>((set, get) => {
    const search = async (
      params: LedgerEntriesSearchParams,
    ): Promise<LedgerViewResult<LedgerEntriesSearchResult>> => {
      try {
        return await client.searchEntries({ scope, params });
      } catch (error) {
        return thrownResult(error);
      }
    };

    const readDetail = async (
      entryId: string,
      historyCursor?: string,
    ): Promise<LedgerViewResult<LedgerViewEntry>> => {
      try {
        return await client.getEntry({
          scope,
          entryId,
          ...(historyCursor === undefined ? {} : { historyCursor }),
        });
      } catch (error) {
        return thrownResult(error);
      }
    };

    const load = async (): Promise<void> => {
      const generation = ++listGeneration;
      const { queryText, filters } = get();
      set((state) => ({
        list: {
          ...IDLE_LIST,
          status: 'loading',
          generation: state.list.generation,
          entries: state.list.entries,
          settled: state.list.settled,
        },
      }));
      const result = await search(
        ledgerViewSearchParams(queryText, filters, {
          limit: pageSize,
        }),
      );
      if (generation !== listGeneration) return;
      if (result.status !== 'ok') {
        set((state) => ({
          list: {
            ...IDLE_LIST,
            status: 'problem',
            generation: state.list.generation,
            problem: problemOf(result),
          },
        }));
        return;
      }
      pendingActivity.clear();
      ownEntries.clear();
      listTop = result.value.entries[0]?.createdAt ?? null;
      set((state) => ({
        newActivityCount: 0,
        list: {
          ...IDLE_LIST,
          status: 'ready',
          generation: state.list.generation + 1,
          entries: result.value.entries,
          nextCursor: result.value.nextCursor,
          hasMore: result.value.hasMore,
          audienceChangePending: isAudienceChangePending(result.value),
          settled: true,
        },
        actors: withActors(state.actors, result.value.actors),
        scrollTop: 0,
      }));
    };

    const rereadLoaded = async (): Promise<void> => {
      const { list, queryText, filters } = get();
      const generation = ++listGeneration;
      const wanted =
        Math.max(pageSize, list.entries.length) + pendingActivity.size;
      const oldestShown =
        list.entries[list.entries.length - 1]?.createdAt ?? null;
      const maxRequests =
        Math.ceil(wanted / LEDGER_VIEW_REFRESH_LIMIT) +
        LEDGER_VIEW_REFRESH_EXTRA_REQUESTS;
      let entries: LedgerEntrySearchItem[] = [];
      let labels: LedgerActorLabel[] = [];
      let nextCursor: string | null = null;
      let hasMore = true;
      let audienceChangePending = list.audienceChangePending;
      const readShown = (): boolean => {
        const last = entries[entries.length - 1];
        return (
          oldestShown === null ||
          (last !== undefined && last.createdAt <= oldestShown)
        );
      };
      for (
        let request = 0;
        request < maxRequests &&
        hasMore &&
        (entries.length < wanted || !readShown());
        request += 1
      ) {
        const result = await search(
          ledgerViewSearchParams(queryText, filters, {
            limit:
              entries.length < wanted
                ? Math.min(LEDGER_VIEW_REFRESH_LIMIT, wanted - entries.length)
                : LEDGER_VIEW_REFRESH_LIMIT,
            ...(nextCursor === null ? {} : { cursor: nextCursor }),
          }),
        );
        if (generation !== listGeneration) return;
        if (result.status !== 'ok') {
          set((state) => ({ list: { ...state.list, loadingMore: false } }));
          return;
        }
        entries = appendPage(entries, result.value.entries);
        labels = [...labels, ...(result.value.actors ?? [])];
        nextCursor = result.value.nextCursor;
        hasMore = result.value.hasMore && nextCursor !== null;
        if (request === 0) {
          audienceChangePending = isAudienceChangePending(result.value);
        }
      }
      set((state) => {
        const held = !state.live || state.liveHeld;
        const shown = new Set(state.list.entries.map((entry) => entry.entryId));
        pendingActivity.clear();
        if (held) {
          for (const entry of entries) {
            if (
              !shown.has(entry.entryId) &&
              !ownEntries.has(entry.entryId) &&
              (listTop === null || entry.createdAt > listTop)
            ) {
              pendingActivity.add(entry.entryId);
            }
          }
        }
        const fresh = new Map(entries.map((entry) => [entry.entryId, entry]));
        const withholding = held && pendingActivity.size > 0;
        const ownAdds = entries.filter(
          (entry) => !shown.has(entry.entryId) && ownEntries.has(entry.entryId),
        );
        const oldestRead = entries[entries.length - 1]?.createdAt ?? null;
        const readPast = (entry: LedgerEntrySearchItem): boolean =>
          !hasMore || (oldestRead !== null && entry.createdAt > oldestRead);
        if (!withholding) listTop = entries[0]?.createdAt ?? listTop;
        return {
          list: {
            ...state.list,
            entries: withholding
              ? [
                  ...ownAdds,
                  ...state.list.entries.flatMap((entry) => {
                    const updated = fresh.get(entry.entryId);
                    return updated ? [updated] : readPast(entry) ? [] : [entry];
                  }),
                ]
              : entries,
            nextCursor: withholding ? state.list.nextCursor : nextCursor,
            hasMore: withholding ? state.list.hasMore : hasMore,
            loadingMore: false,
            loadMoreProblem: null,
            audienceChangePending,
          },
          newActivityCount: pendingActivity.size,
          actors: withActors(state.actors, labels),
        };
      });
    };

    const refresh = (): Promise<void> => {
      if (refreshing !== null) {
        refreshQueued = true;
        return refreshing;
      }
      if (get().list.status !== 'ready') return Promise.resolve();
      const run = rereadLoaded().finally((): void => {
        refreshing = null;
        if (refreshQueued) {
          refreshQueued = false;
          void refresh();
        }
      });
      refreshing = run;
      return run;
    };

    const fetchDetail = async (
      entryId: string,
      options: { readonly quiet: boolean },
    ): Promise<void> => {
      const generation = ++detailGeneration;
      if (!options.quiet) {
        set({
          detail: { ...IDLE_DETAIL, status: 'loading', entryId },
        });
      }
      const result = await readDetail(entryId);
      if (generation !== detailGeneration) return;
      if (result.status !== 'ok') {
        if (
          options.quiet &&
          get().detail.status === 'ready' &&
          !detailOutdated
        ) {
          return;
        }
        set({
          detail: {
            ...IDLE_DETAIL,
            status: 'problem',
            entryId,
            problem: problemOf(result),
          },
        });
        return;
      }
      detailOutdated = false;
      set((state) => ({
        detail: {
          ...IDLE_DETAIL,
          status: 'ready',
          entryId,
          view: result.value,
        },
        actors: withActors(state.actors, result.value.entry.actors),
      }));
    };

    const refetchOutdatedDetail = (entryId: string): Promise<void> => {
      detailOutdated = true;
      return fetchDetail(entryId, { quiet: true });
    };

    const writes = createLedgerViewWriteSlice({
      client,
      scope,
      get,
      set: (update): void => set(update),
      newRequestKey: options.newRequestKey ?? defaultLedgerRequestKey,
      refreshList: (ownEntryId): Promise<void> => {
        if (ownEntryId !== undefined) {
          ownEntries.add(ownEntryId);
          if (pendingActivity.delete(ownEntryId)) {
            set({ newActivityCount: pendingActivity.size });
          }
        }
        const { status } = get().list;
        if (status === 'ready') return refresh();
        return status === 'problem' ? load() : Promise.resolve();
      },
      reloadDetail: (entryId): Promise<void> =>
        get().selectedEntryId === entryId
          ? refetchOutdatedDetail(entryId)
          : Promise.resolve(),
      rereadDetail: (entryId): Promise<void> =>
        get().selectedEntryId === entryId
          ? fetchDetail(entryId, { quiet: false })
          : Promise.resolve(),
      select: (entryId, selectOptions): Promise<void> =>
        get().select(entryId, selectOptions),
    });

    return {
      ...writes.slice,
      scope,
      queryText: '',
      filters: DEFAULT_LEDGER_VIEW_FILTERS,
      list: IDLE_LIST,
      selectedEntryId: null,
      detail: IDLE_DETAIL,
      actors: {},
      scrollTop: 0,
      live: false,
      newActivityCount: 0,
      liveHeld: false,
      setLive: (on): void => {
        set({ live: on });
        if (on && !get().liveHeld && get().newActivityCount > 0) void load();
      },
      holdLive: (held): void => {
        set({ liveHeld: held });
        if (!held && get().live && get().newActivityCount > 0) void load();
      },
      showNewActivity: load,
      load,
      setQueryText: (text): void => {
        set({ queryText: text });
      },
      setFilters: async (filters): Promise<void> => {
        set({ filters });
        await load();
      },
      loadMore: async (): Promise<void> => {
        if (refreshing !== null) {
          await refreshing;
          return get().loadMore();
        }
        const { list, queryText, filters } = get();
        if (
          list.status !== 'ready' ||
          list.loadingMore ||
          list.nextCursor === null
        ) {
          return;
        }
        const generation = listGeneration;
        set({ list: { ...list, loadingMore: true, loadMoreProblem: null } });
        const result = await search(
          ledgerViewSearchParams(queryText, filters, {
            cursor: list.nextCursor,
            limit: pageSize,
          }),
        );
        if (generation !== listGeneration) return;
        if (result.status !== 'ok') {
          if (result.status === 'error' && result.reason === 'CURSOR_EXPIRED') {
            await load();
            return;
          }
          set((state) => ({
            list: {
              ...state.list,
              loadingMore: false,
              loadMoreProblem: problemOf(result),
            },
          }));
          return;
        }
        set((state) => ({
          list: {
            ...state.list,
            entries: appendPage(state.list.entries, result.value.entries),
            nextCursor: result.value.nextCursor,
            hasMore: result.value.hasMore,
            loadingMore: false,
            loadMoreProblem: null,
          },
          actors: withActors(state.actors, result.value.actors),
        }));
      },
      select: async (entryId, selectOptions): Promise<void> => {
        detailOutdated = false;
        set((state) => ({
          selectedEntryId: entryId,
          composer: {
            ...state.composer,
            shown:
              selectOptions?.keepDraft === true ? state.composer.shown : false,
          },
          change:
            state.selectedEntryId === entryId
              ? state.change
              : writes.changeFor(entryId),
        }));
        if (entryId === null) {
          detailGeneration += 1;
          set({ detail: IDLE_DETAIL });
          return;
        }
        await fetchDetail(entryId, { quiet: false });
      },
      reloadDetail: async (): Promise<void> => {
        const { selectedEntryId } = get();
        if (selectedEntryId !== null) {
          await fetchDetail(selectedEntryId, { quiet: false });
        }
      },
      loadMoreHistory: async (): Promise<void> => {
        const { detail } = get();
        const cursor = detail.view?.entry.history?.nextCursor ?? null;
        if (
          detail.status !== 'ready' ||
          detail.entryId === null ||
          detail.view === null ||
          cursor === null ||
          detail.loadingMoreHistory
        ) {
          return;
        }
        const generation = detailGeneration;
        const entryId = detail.entryId;
        set({ detail: { ...detail, loadingMoreHistory: true } });
        const result = await readDetail(entryId, cursor);
        if (generation !== detailGeneration) return;
        set((state) => {
          const current = state.detail;
          const previous = current.view;
          if (result.status !== 'ok' || previous === null) {
            return { detail: { ...current, loadingMoreHistory: false } };
          }
          const mutations = [
            ...(previous.entry.history?.mutations ?? []),
            ...(result.value.entry.history?.mutations ?? []),
          ];
          return {
            detail: {
              ...current,
              loadingMoreHistory: false,
              view: {
                ...result.value,
                entry: {
                  ...result.value.entry,
                  history: {
                    mutations,
                    nextCursor: result.value.entry.history?.nextCursor ?? null,
                  },
                },
              },
            },
            actors: withActors(state.actors, result.value.entry.actors),
          };
        });
      },
      applyChanges: (event): void => {
        const scopeKey = ledgerViewScopeKey(scope);
        const isThisScope = (candidate: LedgerViewScope): boolean =>
          ledgerViewScopeKey(candidate) === scopeKey;
        const changes = event.changes.filter((change) =>
          isThisScope(change.scope),
        );
        const syncChanged =
          event.syncChanged === 'all' ||
          (event.syncChanged ?? []).some(isThisScope);
        if (changes.length === 0 && !syncChanged) return;
        void refresh();
        const { detail } = get();
        const selected = changes.find(
          (change) => change.entryId === detail.entryId,
        );
        if (
          selected !== undefined &&
          detail.status === 'ready' &&
          detail.view !== null &&
          detail.entryId === selected.entryId
        ) {
          const currentRevision = detail.view.entry.entry.revision;
          if (selected.revision > currentRevision) {
            void refetchOutdatedDetail(selected.entryId);
            return;
          }
          if (
            selected.revision === currentRevision ||
            ('titleResolved' in selected && selected.titleResolved === true)
          ) {
            void fetchDetail(selected.entryId, { quiet: true });
            return;
          }
        }
        if (
          syncChanged &&
          detail.status === 'ready' &&
          detail.entryId !== null
        ) {
          void fetchDetail(detail.entryId, { quiet: true });
        }
      },
      revalidate: async (): Promise<void> => {
        const { list, detail, selectedEntryId } = get();
        const reads: Array<Promise<void>> = [];
        if (list.status === 'ready') reads.push(refresh());
        else if (list.status === 'problem') reads.push(load());
        if (
          selectedEntryId !== null &&
          (detail.status === 'ready' || detail.status === 'problem')
        ) {
          reads.push(
            fetchDetail(selectedEntryId, {
              quiet: detail.status === 'ready',
            }),
          );
        }
        await Promise.all(reads);
      },
      reset: (): void => {
        listGeneration += 1;
        detailGeneration += 1;
        detailOutdated = false;
        refreshQueued = false;
        writes.reset();
        pendingActivity.clear();
        ownEntries.clear();
        set((state) => ({
          live: false,
          liveHeld: false,
          newActivityCount: 0,
          closeIntent: null,
          queryText: '',
          filters: DEFAULT_LEDGER_VIEW_FILTERS,
          list: { ...IDLE_LIST, generation: state.list.generation },
          selectedEntryId: null,
          detail: IDLE_DETAIL,
          actors: {},
          scrollTop: 0,
          composer: CLOSED_COMPOSER,
          corrections: EMPTY_LEDGER_VIEW_CORRECTIONS,
          owners: IDLE_OWNERS,
          change: IDLE_CHANGE,
          savedAdopted: null,
        }));
      },
      setScrollTop: (scrollTop): void => {
        set({ scrollTop });
      },
    };
  });
}
