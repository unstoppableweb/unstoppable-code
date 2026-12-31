import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type { LedgerFeedClient } from '@canopy/app-core';
import type {
  LedgerActorLabel,
  LedgerEntrySearchItem,
} from '@canopy/protocol/canopy-core';
import type {
  LedgerFeedAudience,
  LedgerFeedFilters,
  LedgerFeedNotice,
  LedgerFeedOrigin,
  LedgerFeedPage,
  LedgerFeedRequest,
  LedgerFeedRow,
  LedgerViewEntry,
  LedgerTaskViewScope,
  LedgerViewResult,
  LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import { ledgerViewScopeKey } from '@canopy/protocol/ledger-view';
import type {
  LedgerViewSelectOptions,
  LedgerViewStore,
} from './create-ledger-view-store';
import {
  normalizeQuery,
  problemOf,
  thrownResult,
  withActors,
  type LedgerViewProblem,
} from './ledger-view-results';
import {
  applyLedgerDraftPatch,
  blankLedgerViewDraft,
  defaultLedgerRequestKey,
  type LedgerViewComposerState,
  type LedgerViewDraft,
} from './ledger-view-writes';

export const DEFAULT_LEDGER_FEED_FILTERS: LedgerFeedFilters = {
  types: [],
  statuses: [],
  owner: 'anyone',
  author: 'anyone',
  period: 'any',
  includeArchived: false,
};

export const LEDGER_FEED_PAGE_ENTRIES = 25;

export interface LedgerFeedListState {
  readonly status: 'idle' | 'loading' | 'ready' | 'problem';
  readonly generation: number;
  readonly rows: readonly LedgerFeedRow[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly loadMoreProblem: LedgerViewProblem | null;
  readonly problem: LedgerViewProblem | null;
  readonly notice: LedgerFeedNotice | null;
  readonly settled: boolean;
}

export type LedgerViewStoreFor = (scope: LedgerViewScope) => LedgerViewStore;

export interface LedgerFeedComposerState {
  readonly shown: boolean;
  readonly projectId: string | null;
  readonly scope: LedgerTaskViewScope | null;
  readonly draft: LedgerViewDraft | null;
  readonly draftId: string | null;
}

export function ledgerFeedDraft(
  feed: LedgerFeedComposerState,
  view: LedgerViewComposerState | null,
): LedgerViewDraft | null {
  if (feed.scope === null) return feed.draft;
  return view !== null &&
    feed.draftId !== null &&
    view.adoptedId === feed.draftId
    ? view.draft
    : null;
}

export interface LedgerFeedStoreOptions {
  readonly newDraftId?: () => string;
}

export type LedgerFeedRemoteOrigin = Exclude<
  LedgerFeedOrigin,
  { readonly kind: 'this_device' }
>;

export interface LedgerFeedSelectOptions extends LedgerViewSelectOptions {
  readonly remoteOrigin?: LedgerFeedRemoteOrigin;
}

export interface LedgerFeedRemoteDetailState {
  readonly status: 'idle' | 'loading' | 'ready' | 'problem';
  readonly entryId: string | null;
  readonly origin: LedgerFeedRemoteOrigin | null;
  readonly view: LedgerViewEntry | null;
  readonly problem: LedgerViewProblem | null;
  readonly loadingMoreHistory: boolean;
}

export interface LedgerFeedState {
  readonly audience: LedgerFeedAudience;
  readonly showTeammates: boolean;
  readonly onlyThisDevice: boolean;
  readonly queryText: string;
  readonly filters: LedgerFeedFilters;
  readonly list: LedgerFeedListState;
  readonly actors: Readonly<Record<string, LedgerActorLabel>>;
  readonly newActivity: boolean;
  readonly live: boolean;
  readonly liveHeld: boolean;
  readonly activityShownCount: number;
  readonly selectedEntryId: string | null;
  readonly selectedScope: LedgerViewScope | null;
  readonly remoteDetail: LedgerFeedRemoteDetailState;
  readonly composer: LedgerFeedComposerState;
  readonly scrollTop: number;
  readonly load: (options?: { readonly refresh?: boolean }) => Promise<void>;
  readonly setAudience: (audience: LedgerFeedAudience) => Promise<void>;
  readonly setShowTeammates: (on: boolean) => Promise<void>;
  readonly setOnlyThisDevice: (on: boolean) => Promise<void>;
  readonly setLive: (on: boolean) => Promise<void>;
  readonly setLiveHeld: (held: boolean) => Promise<void>;
  readonly setQueryText: (text: string) => void;
  readonly setFilters: (filters: LedgerFeedFilters) => Promise<void>;
  readonly loadMore: () => Promise<void>;
  readonly showMoreEntries: () => Promise<void>;
  readonly checkForNewActivity: () => Promise<void>;
  readonly noteOwnEntry: (entryId: string) => void;
  readonly showNewActivity: () => Promise<void>;
  readonly replaceEntry: (entry: LedgerEntrySearchItem) => void;
  readonly select: (
    entryId: string | null,
    options?: LedgerFeedSelectOptions,
  ) => Promise<void>;
  readonly focusScope: (scope: LedgerViewScope | null) => void;
  readonly startEntry: (viewFor: LedgerViewStoreFor) => void;
  readonly updateDraft: (patch: Partial<LedgerViewDraft>) => void;
  readonly chooseProject: (
    projectId: string,
    viewFor: LedgerViewStoreFor,
  ) => boolean;
  readonly chooseTask: (
    scope: LedgerTaskViewScope,
    viewFor: LedgerViewStoreFor,
  ) => boolean;
  readonly hideEntry: () => void;
  readonly closeEntry: () => void;
  readonly reloadRemoteDetail: () => Promise<void>;
  readonly loadMoreRemoteHistory: () => Promise<void>;
  readonly reset: () => void;
  readonly setScrollTop: (scrollTop: number) => void;
}

export type LedgerFeedStore = UseBoundStore<StoreApi<LedgerFeedState>>;

const LEDGER_FEED_OWN_ENTRIES_MAX = 20;

const IDLE_LIST: LedgerFeedListState = {
  status: 'idle',
  generation: 0,
  rows: [],
  nextCursor: null,
  hasMore: false,
  loadingMore: false,
  loadMoreProblem: null,
  problem: null,
  notice: null,
  settled: false,
};

const CLOSED_FEED_COMPOSER: LedgerFeedComposerState = {
  shown: false,
  projectId: null,
  scope: null,
  draft: null,
  draftId: null,
};

function sameScope(
  left: LedgerViewScope | null,
  right: LedgerViewScope | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    ledgerViewScopeKey(left) === ledgerViewScopeKey(right)
  );
}

function movedDraft(
  draft: LedgerViewDraft,
  sameProject: boolean,
): LedgerViewDraft {
  return {
    ...draft,
    owner: null,
    parent: null,
    referenceFiles: sameProject ? draft.referenceFiles : [],
  };
}

const IDLE_REMOTE_DETAIL: LedgerFeedRemoteDetailState = {
  status: 'idle',
  entryId: null,
  origin: null,
  view: null,
  problem: null,
  loadingMoreHistory: false,
};

function audienceIncludes(
  audience: LedgerFeedAudience,
  origin: LedgerFeedRemoteOrigin,
): boolean {
  return origin.kind === 'teammate'
    ? audience === 'teammates'
    : audience !== 'this_device';
}

function audienceFromOptions(
  showTeammates: boolean,
  onlyThisDevice: boolean,
): LedgerFeedAudience {
  if (onlyThisDevice) return 'this_device';
  return showTeammates ? 'teammates' : 'mine';
}

function hasNoticeOrMissingRows(
  shown: LedgerFeedListState,
  fresh: LedgerFeedPage,
): boolean {
  const passingOutage =
    fresh.notice === 'remote_unavailable' && shown.notice === null;
  if (fresh.notice !== shown.notice && !passingOutage) return true;
  if (passingOutage || fresh.hasMore) return false;

  const freshIds = new Set(fresh.rows.map((row) => row.entry.entryId));
  return shown.rows.some((row) => !freshIds.has(row.entry.entryId));
}

function newRowsInReachedRange(
  shown: LedgerFeedListState,
  fresh: LedgerFeedPage,
): readonly LedgerFeedRow[] {
  const shownIds = new Set(shown.rows.map((row) => row.entry.entryId));
  return fresh.rows.filter(
    (row, index) =>
      !shownIds.has(row.entry.entryId) &&
      (index < shown.rows.length || !shown.hasMore),
  );
}

function hasNewActivity(
  shown: LedgerFeedListState,
  fresh: LedgerFeedPage,
): boolean {
  return (
    hasNoticeOrMissingRows(shown, fresh) ||
    newRowsInReachedRange(shown, fresh).length > 0
  );
}

function refreshedRows(
  rows: readonly LedgerFeedRow[],
  fresh: readonly LedgerFeedRow[],
): LedgerFeedRow[] {
  const byId = new Map(fresh.map((row) => [row.entry.entryId, row]));
  return rows.map((row) => {
    const copy = byId.get(row.entry.entryId);
    return copy !== undefined && copy.entry.revision >= row.entry.revision
      ? copy
      : row;
  });
}

function appendRows(
  rows: readonly LedgerFeedRow[],
  page: readonly LedgerFeedRow[],
): LedgerFeedRow[] {
  const seen = new Set(rows.map((row) => row.entry.entryId));
  return [...rows, ...page.filter((row) => !seen.has(row.entry.entryId))];
}

function readyList(
  page: LedgerFeedPage,
  generation: number,
): LedgerFeedListState {
  return {
    ...IDLE_LIST,
    status: 'ready',
    generation,
    rows: page.rows,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    notice: page.notice,
    settled: true,
  };
}

export function createLedgerFeedStore(
  client: LedgerFeedClient,
  options: LedgerFeedStoreOptions = {},
): LedgerFeedStore {
  const newDraftId = options.newDraftId ?? defaultLedgerRequestKey;
  let listGeneration = 0;
  let detailGeneration = 0;
  let checkGeneration = 0;
  const ownEntries = new Set<string>();

  const noteOwnEntry = (entryId: string): void => {
    ownEntries.delete(entryId);
    ownEntries.add(entryId);
    for (const oldest of Array.from(ownEntries)) {
      if (ownEntries.size <= LEDGER_FEED_OWN_ENTRIES_MAX) break;
      ownEntries.delete(oldest);
    }
  };

  return create<LedgerFeedState>((set, get) => {
    const request = (options: {
      readonly cursor?: string;
      readonly refresh?: boolean;
      readonly peek?: boolean;
    }): LedgerFeedRequest => {
      const { audience, queryText, filters } = get();
      return {
        audience,
        query: normalizeQuery(queryText),
        filters,
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(options.refresh === true ? { refresh: true } : {}),
        ...(options.peek === true ? { peek: true } : {}),
      };
    };

    const searchFeed = async (
      body: LedgerFeedRequest,
    ): Promise<LedgerViewResult<LedgerFeedPage>> => {
      try {
        return await client.searchFeed(body);
      } catch (error) {
        return thrownResult(error);
      }
    };

    const readRemote = async (
      entryId: string,
      historyCursor?: string,
    ): Promise<LedgerViewResult<LedgerViewEntry>> => {
      try {
        return await client.getFeedEntry({
          entryId,
          ...(historyCursor === undefined ? {} : { historyCursor }),
        });
      } catch (error) {
        return thrownResult(error);
      }
    };

    const load = async (
      options: { readonly refresh?: boolean } = {},
    ): Promise<void> => {
      const generation = ++listGeneration;
      set((state) => ({
        list: {
          ...IDLE_LIST,
          status: 'loading',
          generation: state.list.generation,
          rows: state.list.rows,
          settled: state.list.settled,
        },
        newActivity: false,
      }));
      const result = await searchFeed(request(options));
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
      ownEntries.clear();
      set((state) => ({
        list: readyList(result.value, state.list.generation + 1),
        actors: withActors(state.actors, result.value.actors),
        scrollTop: 0,
        activityShownCount: LEDGER_FEED_PAGE_ENTRIES,
      }));
    };

    const setAudienceWithOptions = async (
      audience: LedgerFeedAudience,
      showTeammates: boolean,
      onlyThisDevice: boolean,
    ): Promise<void> => {
      const current = get();
      if (
        audience === current.audience &&
        showTeammates === current.showTeammates &&
        onlyThisDevice === current.onlyThisDevice
      ) {
        return;
      }
      const { origin } = current.remoteDetail;
      if (origin !== null && !audienceIncludes(audience, origin)) {
        detailGeneration += 1;
        set({
          audience,
          showTeammates,
          onlyThisDevice,
          selectedEntryId: null,
          selectedScope: null,
          remoteDetail: IDLE_REMOTE_DETAIL,
        });
      } else {
        set({ audience, showTeammates, onlyThisDevice });
      }
      await load();
    };

    const loadMore = async (): Promise<void> => {
      const { list } = get();
      if (
        list.status !== 'ready' ||
        !list.hasMore ||
        list.loadingMore ||
        list.nextCursor === null
      ) {
        return;
      }
      const generation = listGeneration;
      set((state) => ({
        list: { ...state.list, loadingMore: true, loadMoreProblem: null },
      }));
      const result = await searchFeed(request({ cursor: list.nextCursor }));
      if (generation !== listGeneration) return;
      if (result.status !== 'ok') {
        if (result.status === 'error' && result.reason === 'CURSOR_EXPIRED') {
          await load({ refresh: true });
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
          rows: appendRows(state.list.rows, result.value.rows),
          nextCursor: result.value.nextCursor,
          hasMore: result.value.hasMore,
          loadingMore: false,
          loadMoreProblem: null,
          notice: state.list.notice ?? result.value.notice,
        },
        actors: withActors(state.actors, result.value.actors),
      }));
    };

    const showMoreEntries = async (): Promise<void> => {
      const activityShownCount =
        get().activityShownCount + LEDGER_FEED_PAGE_ENTRIES;
      set({ activityShownCount });
      while (
        get().list.rows.length < activityShownCount &&
        get().list.hasMore
      ) {
        const before = get().list.rows.length;
        await loadMore();
        const { list } = get();
        if (list.rows.length <= before || !list.hasMore) break;
      }
    };

    const checkForNewActivity = async (): Promise<void> => {
      const shown = get().list;
      if (shown.status !== 'ready') return;
      const generation = listGeneration;
      const check = ++checkGeneration;
      const adopt = shown.rows.length === 0;
      const result = await searchFeed(
        request(adopt ? { refresh: true } : { peek: true }),
      );
      if (
        generation !== listGeneration ||
        check !== checkGeneration ||
        result.status !== 'ok'
      ) {
        return;
      }
      const fresh = result.value;
      const { list } = get();
      if (list.status !== 'ready') return;
      if (adopt) {
        if (list.rows.length > 0) return;
        for (const row of fresh.rows) ownEntries.delete(row.entry.entryId);
        set((state) => ({
          list: readyList(fresh, state.list.generation + 1),
          actors: withActors(state.actors, fresh.actors),
          activityShownCount: LEDGER_FEED_PAGE_ENTRIES,
        }));
        return;
      }
      const shownIds = new Set(list.rows.map((row) => row.entry.entryId));
      for (const id of Array.from(ownEntries)) {
        if (shownIds.has(id)) ownEntries.delete(id);
      }
      const own = fresh.rows.filter((row) => ownEntries.has(row.entry.entryId));
      for (const row of own) ownEntries.delete(row.entry.entryId);
      const withOwn =
        own.length === 0 ? list : { ...list, rows: [...own, ...list.rows] };
      const newActivity = hasNewActivity(withOwn, fresh);
      const nonInsertChange = hasNoticeOrMissingRows(withOwn, fresh);
      const { live, liveHeld } = get();
      const insertFreshRows = live && !liveHeld;
      const oldHeadId = list.rows[0]?.entry.entryId;
      const peekReachedOldHead =
        oldHeadId !== undefined &&
        fresh.rows.some((row) => row.entry.entryId === oldHeadId);
      if (insertFreshRows && newActivity && !peekReachedOldHead) {
        await load({ refresh: true });
        return;
      }
      set((state) => {
        const current = new Set(
          state.list.rows.map((row) => row.entry.entryId),
        );
        const ownAdds = own.filter((row) => !current.has(row.entry.entryId));
        const withOwnIds = new Set([
          ...Array.from(current),
          ...ownAdds.map((row) => row.entry.entryId),
        ]);
        const shownWithOwn: LedgerFeedListState = {
          ...state.list,
          rows: [...ownAdds, ...state.list.rows],
        };
        const reachedAdds = insertFreshRows
          ? newRowsInReachedRange(shownWithOwn, fresh).filter(
              (row) => !withOwnIds.has(row.entry.entryId),
            )
          : [];
        const insertedIds = new Set([
          ...ownAdds.map((row) => row.entry.entryId),
          ...reachedAdds.map((row) => row.entry.entryId),
        ]);
        const liveAdds = insertFreshRows
          ? fresh.rows.filter((row) => insertedIds.has(row.entry.entryId))
          : ownAdds;
        return {
          list: {
            ...state.list,
            rows: refreshedRows([...liveAdds, ...state.list.rows], fresh.rows),
          },
          actors: withActors(state.actors, fresh.actors),
          ...(insertFreshRows
            ? { newActivity: nonInsertChange }
            : newActivity
              ? { newActivity: true }
              : {}),
          ...(insertFreshRows
            ? { activityShownCount: state.activityShownCount + liveAdds.length }
            : {}),
        };
      });
    };

    const showNewActivity = (): Promise<void> => load({ refresh: true });

    const fetchRemoteDetail = async (
      entryId: string,
      origin: LedgerFeedRemoteOrigin,
    ): Promise<void> => {
      const generation = ++detailGeneration;
      set({
        remoteDetail: {
          ...IDLE_REMOTE_DETAIL,
          status: 'loading',
          entryId,
          origin,
        },
      });
      const result = await readRemote(entryId);
      if (generation !== detailGeneration) return;
      if (result.status !== 'ok') {
        set({
          remoteDetail: {
            ...IDLE_REMOTE_DETAIL,
            status: 'problem',
            entryId,
            origin,
            problem: problemOf(result),
          },
        });
        return;
      }
      set((state) => ({
        remoteDetail: {
          ...IDLE_REMOTE_DETAIL,
          status: 'ready',
          entryId,
          origin,
          view: result.value,
        },
        actors: withActors(state.actors, result.value.entry.actors),
      }));
    };

    const select = async (
      entryId: string | null,
      selectOptions?: LedgerFeedSelectOptions,
    ): Promise<void> => {
      detailGeneration += 1;
      const row =
        entryId === null
          ? undefined
          : get().list.rows.find(
              (candidate) => candidate.entry.entryId === entryId,
            );
      set((state) => ({
        selectedEntryId: entryId,
        selectedScope:
          row?.origin.kind === 'this_device' ? row.origin.scope : null,
        remoteDetail: IDLE_REMOTE_DETAIL,
        composer: {
          ...state.composer,
          shown:
            selectOptions?.keepDraft === true ? state.composer.shown : false,
        },
      }));
      if (entryId === null) return;
      const origin =
        row === undefined ? selectOptions?.remoteOrigin : row.origin;
      if (origin === undefined || origin.kind === 'this_device') return;
      await fetchRemoteDetail(entryId, origin);
    };

    const reloadRemoteDetail = async (): Promise<void> => {
      const { remoteDetail } = get();
      if (remoteDetail.entryId === null || remoteDetail.origin === null) {
        return;
      }
      await fetchRemoteDetail(remoteDetail.entryId, remoteDetail.origin);
    };

    const loadMoreRemoteHistory = async (): Promise<void> => {
      const { remoteDetail } = get();
      const view = remoteDetail.view;
      const history = view?.entry.history;
      if (
        remoteDetail.status !== 'ready' ||
        remoteDetail.loadingMoreHistory ||
        remoteDetail.entryId === null ||
        view === null ||
        history === null ||
        history === undefined ||
        history.nextCursor === null
      ) {
        return;
      }
      const generation = detailGeneration;
      const { entryId } = remoteDetail;
      set((state) => ({
        remoteDetail: { ...state.remoteDetail, loadingMoreHistory: true },
      }));
      const result = await readRemote(entryId, history.nextCursor);
      if (generation !== detailGeneration) return;
      if (result.status !== 'ok' || result.value.entry.history === null) {
        set((state) => ({
          remoteDetail: { ...state.remoteDetail, loadingMoreHistory: false },
        }));
        return;
      }
      const more = result.value.entry.history;
      set((state) => ({
        remoteDetail: {
          ...state.remoteDetail,
          loadingMoreHistory: false,
          view: {
            ...view,
            entry: {
              ...view.entry,
              history: {
                mutations: [...history.mutations, ...more.mutations],
                nextCursor: more.nextCursor,
              },
            },
          },
        },
        actors: withActors(state.actors, result.value.entry.actors),
      }));
    };

    return {
      audience: 'mine',
      showTeammates: false,
      onlyThisDevice: false,
      queryText: '',
      filters: DEFAULT_LEDGER_FEED_FILTERS,
      list: IDLE_LIST,
      actors: {},
      newActivity: false,
      live: false,
      liveHeld: false,
      activityShownCount: LEDGER_FEED_PAGE_ENTRIES,
      selectedEntryId: null,
      selectedScope: null,
      remoteDetail: IDLE_REMOTE_DETAIL,
      composer: CLOSED_FEED_COMPOSER,
      scrollTop: 0,
      load,
      setAudience: async (audience): Promise<void> => {
        const showTeammates = audience === 'teammates';
        const onlyThisDevice = audience === 'this_device';
        await setAudienceWithOptions(audience, showTeammates, onlyThisDevice);
      },
      setShowTeammates: async (on): Promise<void> => {
        const onlyThisDevice = on ? false : get().onlyThisDevice;
        const showTeammates = on;
        await setAudienceWithOptions(
          audienceFromOptions(showTeammates, onlyThisDevice),
          showTeammates,
          onlyThisDevice,
        );
      },
      setOnlyThisDevice: async (on): Promise<void> => {
        const showTeammates = on ? false : get().showTeammates;
        const onlyThisDevice = on;
        await setAudienceWithOptions(
          audienceFromOptions(showTeammates, onlyThisDevice),
          showTeammates,
          onlyThisDevice,
        );
      },
      setLive: async (on): Promise<void> => {
        const current = get();
        if (current.live === on) return;
        set({ live: on });
        if (on && current.newActivity && !current.liveHeld) {
          await checkForNewActivity();
        }
      },
      setLiveHeld: async (held): Promise<void> => {
        const current = get();
        set({ liveHeld: held });
        if (!held && current.live && current.newActivity) {
          await checkForNewActivity();
        }
      },
      setQueryText: (text): void => {
        set({ queryText: text });
      },
      setFilters: async (filters): Promise<void> => {
        set({ filters });
        await load();
      },
      loadMore,
      showMoreEntries,
      checkForNewActivity,
      noteOwnEntry,
      showNewActivity,
      replaceEntry: (entry): void => {
        const { rows } = get().list;
        const index = rows.findIndex(
          (row) => row.entry.entryId === entry.entryId,
        );
        const row = rows[index];
        if (row === undefined || row.entry.revision > entry.revision) return;
        set((state) => ({
          list: {
            ...state.list,
            rows: state.list.rows.map((candidate) =>
              candidate.entry.entryId === entry.entryId
                ? { ...candidate, entry }
                : candidate,
            ),
          },
        }));
      },
      select,
      focusScope: (scope): void => {
        detailGeneration += 1;
        set((state) => ({
          selectedEntryId: null,
          selectedScope: scope,
          remoteDetail: IDLE_REMOTE_DETAIL,
          composer: { ...state.composer, shown: false },
        }));
      },
      startEntry: (viewFor): void => {
        const { composer } = get();
        const view = composer.scope === null ? null : viewFor(composer.scope);
        let next: LedgerFeedComposerState;
        if (view === null && composer.draft !== null) {
          next = { ...composer, shown: true };
        } else if (
          view !== null &&
          ledgerFeedDraft(composer, view.getState().composer) !== null
        ) {
          view.getState().startEntry();
          next = { ...composer, shown: true };
        } else {
          next = {
            shown: true,
            projectId: composer.projectId,
            scope: null,
            draft: blankLedgerViewDraft('TASK'),
            draftId: newDraftId(),
          };
        }
        detailGeneration += 1;
        set({
          composer: next,
          selectedEntryId: null,
          selectedScope: null,
          remoteDetail: IDLE_REMOTE_DETAIL,
        });
      },
      updateDraft: (patch): void => {
        set((state) =>
          state.composer.draft === null
            ? {}
            : {
                composer: {
                  ...state.composer,
                  draft: applyLedgerDraftPatch(state.composer.draft, patch),
                },
              },
        );
      },
      chooseProject: (projectId, viewFor): boolean => {
        const { composer } = get();
        if (composer.projectId === projectId) return true;
        let draft = composer.draft ?? blankLedgerViewDraft('TASK');
        if (composer.scope !== null) {
          const released = viewFor(composer.scope).getState().releaseDraft();
          if (released === null) return false;
          draft = movedDraft(released, false);
        }
        set({ composer: { ...composer, projectId, scope: null, draft } });
        return true;
      },
      chooseTask: (scope, viewFor): boolean => {
        const { composer } = get();
        if (sameScope(composer.scope, scope)) return true;
        const target = viewFor(scope);
        if (target.getState().composer.draft !== null) return false;
        const source = composer.scope === null ? null : viewFor(composer.scope);
        let draft = composer.draft ?? blankLedgerViewDraft('TASK');
        if (source !== null) {
          const released = source.getState().releaseDraft();
          if (released === null) return false;
          draft = released;
        }
        const from = composer.scope?.projectId ?? composer.projectId;
        const draftId = composer.draftId ?? newDraftId();
        if (
          !target
            .getState()
            .adoptDraft(movedDraft(draft, from === scope.projectId), draftId)
        ) {
          source?.getState().adoptDraft(draft, draftId);
          return false;
        }
        set({
          composer: {
            shown: composer.shown,
            projectId: scope.projectId,
            scope,
            draft: null,
            draftId,
          },
        });
        return true;
      },
      hideEntry: (): void => {
        set((state) => ({ composer: { ...state.composer, shown: false } }));
      },
      closeEntry: (): void => {
        set({ composer: CLOSED_FEED_COMPOSER });
      },
      reloadRemoteDetail,
      loadMoreRemoteHistory,
      reset: (): void => {
        listGeneration += 1;
        detailGeneration += 1;
        checkGeneration += 1;
        ownEntries.clear();
        set((state) => ({
          audience: 'mine',
          showTeammates: false,
          onlyThisDevice: false,
          queryText: '',
          filters: DEFAULT_LEDGER_FEED_FILTERS,
          list: { ...IDLE_LIST, generation: state.list.generation },
          actors: {},
          newActivity: false,
          live: false,
          liveHeld: false,
          activityShownCount: LEDGER_FEED_PAGE_ENTRIES,
          selectedEntryId: null,
          selectedScope: null,
          remoteDetail: IDLE_REMOTE_DETAIL,
          composer: CLOSED_FEED_COMPOSER,
          scrollTop: 0,
        }));
      },
      setScrollTop: (scrollTop): void => {
        set({ scrollTop });
      },
    };
  });
}
