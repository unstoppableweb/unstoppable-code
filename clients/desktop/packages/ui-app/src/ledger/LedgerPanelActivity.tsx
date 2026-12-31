'use client';

import { LedgerActivityPrompt } from '@canopy/ui-shared/components';
import { Surface } from '@canopy/ui-shared/components';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  LedgerClient,
  LedgerFilePicker,
  LedgerNavigator,
} from '@canopy/app-core';
import {
  DEFAULT_LEDGER_VIEW_FILTERS,
  type LedgerViewStore,
} from '@canopy/app-state';
import type { LedgerEntrySearchItem } from '@canopy/protocol/canopy-core';
import {
  isLedgerTaskViewScope,
  type LedgerViewFilters,
} from '@canopy/protocol/ledger-view';
import {
  Button,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorState,
  LedgerComposerPrompt,
  LedgerFilterMenu,
  LedgerThreadList,
  LedgerThreadListSkeleton,
  Notice,
  SearchField,
  ToggleSwitch,
  isLedgerViewFiltered,
  useRetry,
  type LedgerEntrySlots,
} from '@canopy/ui-shared/components';
import { ledgerActorName } from '@canopy/ui-shared/lib';
import { LedgerComposer } from './LedgerComposer';
import {
  LedgerCloseIntentPrompt,
  type LedgerCloseIntentChoice,
} from './ledger-close-intent';
import { FeedSectionHeading } from './ledger-feed-sections';
import {
  createLedgerScopeActions,
  ledgerReadItem,
  ledgerScopeKey,
  ledgerScopeOpenEntry,
  ledgerThreadRootIds,
  useLedgerCorrectionPlacements,
  ledgerWritableEntrySlots,
  ledgerWritableSlotsDeps,
  placeLedgerOpenEntry,
  useLedgerNow,
  useLedgerScopeRowsState,
  useLedgerSlotsCache,
  type LedgerOpenError,
} from './ledger-scope-rows';
import { problemCopy } from './ledger-problem-copy';
import { Divider } from '@canopy/ui-shared/components';

const SEARCH_DEBOUNCE_MS = 250;
const SEARCH_INPUT_MAX_LENGTH = 256;
const DEFAULT_PERSON_NAME = 'You';
export const LEDGER_PANEL_PAGE_SIZE = 20;

export interface LedgerPanelActivityProps {
  readonly store: LedgerViewStore;
  readonly client: LedgerClient;
  readonly navigator: LedgerNavigator;
  readonly files?: LedgerFilePicker;
  readonly personName?: string;
  readonly heading?: boolean;
  readonly scrollContainer?: 'own' | 'parent';
  readonly scrollElement?: () => HTMLElement | null;
}

function PanelToolbar({
  store,
  onSearchChange,
  onFiltersChange,
}: {
  readonly store: LedgerViewStore;
  readonly onSearchChange: (text: string) => void;
  readonly onFiltersChange: (filters: LedgerViewFilters) => void;
}): JSX.Element {
  const { queryText, filters } = store(
    useShallow((state) => ({
      queryText: state.queryText,
      filters: state.filters,
    })),
  );
  return (
    <Surface
      data-testid="ledger-toolbar"
      variant="section"
      boundary="bottom"
      padding="section-compact"
      gap="inline"
      direction="row"
      className="shrink-0 items-center"
    >
      <LedgerFilterMenu filters={filters} onChange={onFiltersChange} />
      <SearchField
        data-testid="ledger-search"
        value={queryText}
        maxLength={SEARCH_INPUT_MAX_LENGTH}
        onValueChange={onSearchChange}
        placeholder="Search entries"
        aria-label="Search entries"
        className="min-w-0 flex-1"
      />
    </Surface>
  );
}

function PanelComposerRow({
  store,
  files,
  personName,
}: {
  readonly store: LedgerViewStore;
  readonly files: LedgerFilePicker | undefined;
  readonly personName: string;
}): JSX.Element {
  const { shown, draft } = store(
    useShallow((state) => ({
      shown: state.composer.shown,
      draft: state.composer.draft,
    })),
  );
  if (shown && draft !== null) {
    return (
      <div>
        <div className="pb-3">
          <LedgerComposer store={store} files={files} />
        </div>
        <Divider />
      </div>
    );
  }
  return (
    <LedgerComposerPrompt
      density="panel"
      personName={personName}
      testId="ledger-add-entry"
      {...(draft === null ? {} : { label: 'Continue draft' })}
      disabledReason={null}
      onOpen={() => store.getState().startEntry()}
    />
  );
}

export function LedgerPanelActivity({
  store,
  client,
  navigator,
  files,
  personName = DEFAULT_PERSON_NAME,
  heading = false,
  scrollContainer = 'own',
  scrollElement: parentScrollElement,
}: LedgerPanelActivityProps): JSX.Element {
  const {
    scope,
    list,
    actors,
    filtered,
    live,
    newActivityCount,
    liveHeld,
    closeIntent,
  } = store(
    useShallow((state) => ({
      scope: state.scope,
      list: state.list,
      actors: state.actors,
      filtered:
        isLedgerViewFiltered(state.filters) ||
        (state.filters.rootChat ?? null) !== null ||
        state.queryText.trim().length > 0,
      live: state.live,
      newActivityCount: state.newActivityCount,
      liveHeld: state.liveHeld,
      closeIntent: state.closeIntent,
    })),
  );
  const rows = useLedgerScopeRowsState(store);
  const { selectedEntryId, detail, change, correctionIds } = rows;
  const [openError, setOpenError] = useState<LedgerOpenError | null>(null);
  const listRetry = useRetry(() => store.getState().load());
  const [retriedProblem, setRetriedProblem] = useState(list.problem);
  const listRetrying = listRetry.retrying && list.status === 'loading';
  const shownProblem =
    list.status === 'problem' && list.problem !== null
      ? list.problem
      : listRetrying
        ? retriedProblem
        : null;
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const listScrollRef = useRef<HTMLDivElement>(null);
  const now = useLedgerNow();

  const listIdle = list.status === 'idle';
  const revalidatedStore = useRef<LedgerViewStore | null>(null);
  useEffect(() => {
    const state = store.getState();
    if (state.list.status === 'idle') {
      void state.load();
    } else if (revalidatedStore.current !== store) {
      void state.revalidate();
    }
    revalidatedStore.current = store;
  }, [store, listIdle]);

  useEffect(
    () =>
      client.subscribeChanges((event) => store.getState().applyChanges(event)),
    [client, store],
  );

  useEffect(
    () => (): void => {
      if (searchTimer.current !== undefined) clearTimeout(searchTimer.current);
    },
    [],
  );

  useLayoutEffect(() => {
    if (scrollContainer === 'parent') return;
    const element = listScrollRef.current;
    if (element !== null) element.scrollTop = store.getState().scrollTop;
  }, [scrollContainer, store]);

  useEffect(() => (): void => store.getState().holdLive(false), [store]);

  const onSearchChange = useCallback(
    (text: string): void => {
      store.getState().setQueryText(text);
      if (searchTimer.current !== undefined) clearTimeout(searchTimer.current);
      searchTimer.current = setTimeout(() => {
        searchTimer.current = undefined;
        void store.getState().load();
      }, SEARCH_DEBOUNCE_MS);
    },
    [store],
  );

  const onFiltersChange = useCallback(
    (next: LedgerViewFilters): void => {
      void store.getState().setFilters(next);
    },
    [store],
  );

  const clearSearchAndFilters = useCallback((): void => {
    if (searchTimer.current !== undefined) clearTimeout(searchTimer.current);
    store.getState().setQueryText('');
    void store.getState().setFilters(DEFAULT_LEDGER_VIEW_FILTERS);
  }, [store]);

  const actions = useMemo(
    () =>
      createLedgerScopeActions({
        view: () => store,
        client,
        navigator,
        onOpenError: setOpenError,
      }),
    [store, client, navigator],
  );

  const onToggleOpen = useCallback(
    (entryId: string | null): void => {
      setOpenError(null);
      if (entryId === null) actions.close();
      else actions.open(entryId);
    },
    [actions],
  );

  const onShowEntry = useCallback(
    (entryId: string): void => {
      setOpenError(null);
      actions.open(entryId);
    },
    [actions],
  );

  const onLoadMore = useCallback((): void => {
    void store.getState().loadMore();
  }, [store]);

  const getOwnScrollElement = useCallback(
    (): HTMLElement | null => listScrollRef.current,
    [],
  );
  const threadListScrollElement =
    scrollContainer === 'parent' ? parentScrollElement : getOwnScrollElement;

  const openEntry = useMemo(
    () =>
      ledgerScopeOpenEntry(
        { selectedEntryId, detail, change },
        actions,
        openError,
      ),
    [selectedEntryId, detail, change, actions, openError],
  );
  const openView = openEntry?.view ?? null;
  const openItem = useMemo(() => ledgerReadItem(openView), [openView]);
  const placed = useMemo(
    () => placeLedgerOpenEntry(list.entries, openItem),
    [list.entries, openItem],
  );

  const slotsCache = useLedgerSlotsCache();
  const entrySlots = useCallback(
    (entry: LedgerEntrySearchItem): LedgerEntrySlots => {
      const input = {
        entry,
        ownerName: ledgerActorName(entry.owner, actors),
        rows,
        actions,
      };
      return slotsCache(entry.entryId, ledgerWritableSlotsDeps(input), () =>
        ledgerWritableEntrySlots(input),
      );
    },
    [slotsCache, actors, rows, actions],
  );

  const roots = useMemo(
    () => ledgerThreadRootIds(placed.entries),
    [placed.entries],
  );
  const pinnedId = placed.pinnedEntry?.entryId ?? null;
  const correctionDrafts = useMemo(
    () =>
      correctionIds.map((entryId) => ({
        store,
        entryId,
        scopeKey: ledgerScopeKey(scope),
      })),
    [correctionIds, scope, store],
  );
  const { corrections, unlisted } = useLedgerCorrectionPlacements(
    correctionDrafts,
    roots,
    pinnedId,
    'panel',
    personName,
    files,
  );
  const closeIntentEntry =
    closeIntent === null
      ? null
      : (list.entries.find((entry) => entry.entryId === closeIntent.entryId) ??
        (openItem?.entryId === closeIntent.entryId ? openItem : null));
  const closeIntentKind =
    closeIntentEntry?.type === 'OPERATION' || closeIntentEntry?.type === 'TASK'
      ? closeIntentEntry.type
      : null;
  const closeIntentPrompt = useMemo(() => {
    if (closeIntent === null || closeIntentKind === null) return null;
    return (
      <LedgerCloseIntentPrompt
        openCount={closeIntent.openCount}
        openCountIsLowerBound={closeIntent.openCountIsLowerBound}
        kind={closeIntentKind}
        testId="ledger-panel-close-intent"
        onChoose={async (
          choice: LedgerCloseIntentChoice,
        ): Promise<{ readonly ok: true }> => {
          await store.getState().resolveCloseIntent(choice);
          return { ok: true };
        }}
      />
    );
  }, [closeIntent, closeIntentKind, store]);
  const closeIntentThreadRootId =
    closeIntent === null
      ? null
      : (roots.get(closeIntent.entryId) ??
        (pinnedId === closeIntent.entryId ? pinnedId : null));
  const showCloseIntentInThread =
    closeIntentPrompt !== null &&
    closeIntentThreadRootId !== null &&
    list.status !== 'problem' &&
    (placed.entries.length > 0 || placed.pinnedEntry !== null);
  const correctionsWithCloseIntent = useMemo(() => {
    if (!showCloseIntentInThread || closeIntentThreadRootId === null) {
      return corrections;
    }
    const combined = new Map(corrections);
    const existing = corrections.get(closeIntentThreadRootId);
    combined.set(
      closeIntentThreadRootId,
      <>
        {existing}
        <Surface variant="section" boundary="bottom" padding="compact">
          {closeIntentPrompt}
        </Surface>
      </>,
    );
    return combined;
  }, [
    closeIntentPrompt,
    closeIntentThreadRootId,
    corrections,
    showCloseIntentInThread,
  ]);
  const unlistedCorrectionForms = useMemo(
    () =>
      unlisted.map((draft) => (
        <div key={`${draft.scopeKey}:${draft.entryId}`}>
          <div className="pb-3">
            <LedgerComposer
              store={draft.store}
              correctionOf={draft.entryId}
              files={files}
              autoFocusContent={false}
            />
          </div>
          <Divider />
        </div>
      )),
    [files, unlisted],
  );

  const pendingOpen =
    openEntry !== null &&
    openEntry.view === null &&
    !placed.entries.some((entry) => entry.entryId === openEntry.entryId)
      ? openEntry.readState
      : null;
  const composer = useMemo(
    (): ReactNode => (
      <>
        <PanelComposerRow store={store} files={files} personName={personName} />
        {unlistedCorrectionForms}
        {pendingOpen !== null && pendingOpen !== undefined && (
          <div>
            <div className="py-3">{pendingOpen}</div>
            <Divider />
          </div>
        )}
      </>
    ),
    [store, files, personName, unlistedCorrectionForms, pendingOpen],
  );

  const loadMoreError =
    list.loadMoreProblem === null ? null : "Couldn't load more entries.";
  const showNewActivity = newActivityCount > 0 && (!live || liveHeld);

  let listBody: ReactNode;
  if (shownProblem !== null) {
    const copy = problemCopy(shownProblem, 'list');
    listBody = (
      <>
        {composer}
        <ErrorState
          testId="ledger-list-problem"
          retryTestId="ledger-list-retry"
          space="panel"
          message={copy.message}
          retrying={listRetrying}
          onRetry={
            copy.retry
              ? (): void => {
                  setRetriedProblem(shownProblem);
                  listRetry.retry();
                }
              : undefined
          }
        />
      </>
    );
  } else if (!list.settled && list.entries.length === 0) {
    listBody = (
      <>
        {composer}
        <div className="flex min-h-0 flex-1 flex-col">
          <DelayedLoadingPlaceholder slowNote="Still loading the Feed…">
            <LedgerThreadListSkeleton density="panel" />
          </DelayedLoadingPlaceholder>
        </div>
      </>
    );
  } else if (placed.entries.length === 0 && placed.pinnedEntry === null) {
    listBody = (
      <>
        {composer}
        {filtered ? (
          <EmptyState
            testId="ledger-empty-filtered"
            title="No matching entries"
            subtitle="Try other words or filters."
            action={
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={clearSearchAndFilters}
              >
                Clear search and filters
              </Button>
            }
          />
        ) : (
          <EmptyState
            testId="ledger-empty"
            title="No entries yet"
            subtitle="Agents add entries as they work, and each new summary adds one."
          />
        )}
      </>
    );
  } else {
    listBody = (
      <LedgerThreadList
        entries={placed.entries}
        placementKey={list.generation}
        actors={actors}
        density="panel"
        now={now}
        timeField="createdAt"
        openEntry={openEntry}
        onToggleOpen={onToggleOpen}
        onOpenFile={actions.openFile}
        onShowEntry={onShowEntry}
        entrySlots={entrySlots}
        corrections={correctionsWithCloseIntent}
        pinnedEntry={placed.pinnedEntry}
        composer={composer}
        hasMore={list.hasMore}
        loadingMore={list.loadingMore}
        loadMoreError={loadMoreError}
        onLoadMore={onLoadMore}
        scrollElement={threadListScrollElement}
      />
    );
  }

  const panel = (
    <div
      data-testid="ledger-panel"
      {...(isLedgerTaskViewScope(scope)
        ? {
            'data-project-id': scope.projectId,
            'data-worktree-id': scope.worktreeId,
          }
        : {})}
      className={
        scrollContainer === 'own'
          ? 'flex min-h-0 min-w-0 flex-1 flex-col'
          : 'min-w-0'
      }
    >
      {heading && (
        <FeedSectionHeading
          title="Activity"
          testId="ledger-panel-activity-heading"
          actions={
            <div className="flex items-center gap-2 text-xs fg-secondary">
              <span>Live</span>
              <ToggleSwitch
                label="Live"
                checked={live}
                dataTestId="ledger-panel-live"
                onChange={(on) => store.getState().setLive(on)}
              />
            </div>
          }
        />
      )}
      <PanelToolbar
        store={store}
        onSearchChange={onSearchChange}
        onFiltersChange={onFiltersChange}
      />
      <div
        ref={listScrollRef}
        data-testid="ledger-list-pane"
        onPointerEnter={() => store.getState().holdLive(true)}
        onPointerLeave={() => store.getState().holdLive(false)}
        onScroll={
          scrollContainer === 'own'
            ? (event): void =>
                store.getState().setScrollTop(event.currentTarget.scrollTop)
            : undefined
        }
        className={
          scrollContainer === 'own'
            ? 'flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3'
            : 'flex min-w-0 flex-col gap-3 p-3'
        }
      >
        {showNewActivity && (
          <LedgerActivityPrompt>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="ledger-panel-new-activity"
              onClick={() => void store.getState().showNewActivity()}
            >
              Show new activity
              <span className="text-xs tabular-nums fg-secondary">
                · {newActivityCount} new
              </span>
            </Button>
          </LedgerActivityPrompt>
        )}
        {list.status === 'ready' && list.audienceChangePending && (
          <Notice
            data-testid="ledger-audience-change-pending"
            title="Sharing change waiting to sync"
          >
            Who can see these entries changes once this device syncs.
          </Notice>
        )}
        {closeIntentPrompt !== null &&
          !showCloseIntentInThread &&
          closeIntentPrompt}
        {listBody}
      </div>
    </div>
  );

  return heading ? (
    <section data-testid="ledger-panel-activity" className="min-w-0">
      {panel}
    </section>
  ) : (
    panel
  );
}
