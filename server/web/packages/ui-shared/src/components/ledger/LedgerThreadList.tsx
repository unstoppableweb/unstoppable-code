'use client';

import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  LedgerActorLabel,
  LedgerEntrySearchItem,
  LedgerFileRef,
} from '@canopy/protocol/canopy-core';
import {
  groupLedgerThreads,
  type LedgerThread,
} from '../../lib/ledger-threads';
import { Button } from '../../primitives/Button';
import { BusyLabel } from '../../primitives/BusyLabel';
import { ErrorBanner } from '../../primitives/StatusBlocks';
import { LedgerEntryThread } from './LedgerEntryThread';
import type { LedgerEntryPostContext } from './LedgerEntryPost';
import type { LedgerEntryRowDetails } from './ledger-entry-attribution';
import type {
  LedgerDensity,
  LedgerEntrySlots,
  LedgerOpenEntry,
} from './ledger-entry-slots';

export const LEDGER_THREAD_LIST_VIRTUALIZED_THRESHOLD = 120;
const ESTIMATED_THREAD_HEIGHT_PX = 160;

function estimateThreadHeight(): number {
  return ESTIMATED_THREAD_HEIGHT_PX;
}

export interface LedgerThreadListProps {
  readonly entries: readonly LedgerEntrySearchItem[];
  readonly actors: Readonly<Record<string, LedgerActorLabel>>;
  readonly density: LedgerDensity;
  readonly now: Date;
  readonly timeField?: 'createdAt' | 'updatedAt';
  readonly placementKey?: string | number;
  readonly openEntry: LedgerOpenEntry | null;
  readonly onToggleOpen: (entryId: string | null) => void;
  readonly onOpenFile: (
    entry: LedgerEntrySearchItem,
    file: LedgerFileRef,
  ) => void;
  readonly onShowEntry?: (entryId: string) => void;
  readonly rowDetails?: (entry: LedgerEntrySearchItem) => LedgerEntryRowDetails;
  readonly entrySlots?: (
    entry: LedgerEntrySearchItem,
  ) => LedgerEntrySlots | undefined;
  readonly corrections?: ReadonlyMap<string, ReactNode>;
  readonly pinnedEntry?: LedgerEntrySearchItem | null;
  readonly composer?: ReactNode;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly loadMoreError: string | null;
  readonly onLoadMore: () => void;
  readonly loadMoreTestId?: string;
  readonly scrollElement?: () => HTMLElement | null;
}

function threadOwnsEntry(
  thread: LedgerThread<LedgerEntrySearchItem>,
  openEntry: LedgerOpenEntry | null,
): boolean {
  if (openEntry === null) return false;
  return (
    thread.root.entryId === openEntry.entryId ||
    thread.corrections.some(
      (correction) => correction.entryId === openEntry.entryId,
    )
  );
}

type ThreadRenderer = (
  thread: LedgerThread<LedgerEntrySearchItem>,
) => JSX.Element;

function useScrollMargin(
  windowRef: { readonly current: HTMLElement | null },
  scrollElement: () => HTMLElement | null,
): number {
  const [scrollMargin, setScrollMargin] = useState(0);
  const measure = useCallback((): void => {
    const scroller = scrollElement();
    const element = windowRef.current;
    if (scroller === null || element === null) return;
    const margin = Math.round(
      element.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop,
    );
    setScrollMargin((previous) => (previous === margin ? previous : margin));
  }, [scrollElement, windowRef]);
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    const scroller = scrollElement();
    if (scroller === null || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const observer = new ResizeObserver(measure);
    for (const child of Array.from(scroller.children)) observer.observe(child);
    return (): void => observer.disconnect();
  }, [measure, scrollElement]);
  return scrollMargin;
}

function VirtualizedThreads({
  threads,
  scrollElement,
  renderThread,
  openEntry,
}: {
  readonly threads: readonly LedgerThread<LedgerEntrySearchItem>[];
  readonly scrollElement: () => HTMLElement | null;
  readonly renderThread: ThreadRenderer;
  readonly openEntry: LedgerOpenEntry | null;
}): JSX.Element {
  const windowRef = useRef<HTMLDivElement>(null);
  const getItemKey = useCallback(
    (index: number): string => threads[index]?.root.entryId ?? String(index),
    [threads],
  );
  const scrollMargin = useScrollMargin(windowRef, scrollElement);
  const virtualizer = useVirtualizer({
    count: threads.length,
    getScrollElement: scrollElement,
    getItemKey,
    estimateSize: estimateThreadHeight,
    overscan: 12,
    scrollMargin,
  });
  const measure = useCallback(
    (element: HTMLDivElement | null): void => {
      virtualizer.measureElement(element);
    },
    [virtualizer],
  );
  const revealedEntryId = useRef<string | null>(null);
  useLayoutEffect(() => {
    const entryId = openEntry?.entryId ?? null;
    if (entryId === revealedEntryId.current) return;
    const index = threads.findIndex((thread) =>
      threadOwnsEntry(thread, openEntry),
    );
    if (entryId !== null && index < 0) return;
    revealedEntryId.current = entryId;
    if (
      index < 0 ||
      virtualizer.getVirtualItems().some((item) => item.index === index)
    ) {
      return;
    }
    virtualizer.scrollToIndex(index, { align: 'start' });
  }, [openEntry, threads, virtualizer]);
  const virtualItems = virtualizer.getVirtualItems();
  const first = virtualItems[0];
  const paddingTop = first === undefined ? 0 : first.start - scrollMargin;
  const last = virtualItems[virtualItems.length - 1];
  const paddingBottom =
    last === undefined
      ? 0
      : virtualizer.getTotalSize() - (last.end - scrollMargin);

  return (
    <div
      ref={windowRef}
      data-testid="ledger-thread-window"
      className="flex flex-col"
    >
      {paddingTop > 0 && (
        <div aria-hidden="true" style={{ height: paddingTop }} />
      )}
      {virtualItems.map((virtualItem) => {
        const thread = threads[virtualItem.index];
        if (thread === undefined) return null;
        const isLast = virtualItem.index === threads.length - 1;
        return (
          <div
            key={thread.root.entryId}
            data-index={virtualItem.index}
            ref={measure}
            className={isLast ? undefined : 'border-b border-line-base'}
          >
            {renderThread(thread)}
          </div>
        );
      })}
      {paddingBottom > 0 && (
        <div aria-hidden="true" style={{ height: paddingBottom }} />
      )}
    </div>
  );
}

interface LedgerThreadPlacement {
  readonly placementKey: string | number | undefined;
  readonly entries: readonly LedgerEntrySearchItem[];
  readonly threads: readonly LedgerThread<LedgerEntrySearchItem>[];
}

function useLedgerThreadPlacement(
  entries: readonly LedgerEntrySearchItem[],
  placementKey: string | number | undefined,
): readonly LedgerThread<LedgerEntrySearchItem>[] {
  const [placement, setPlacement] = useState<LedgerThreadPlacement>(() => ({
    placementKey,
    entries,
    threads: groupLedgerThreads(entries),
  }));
  if (
    placement.entries === entries &&
    placement.placementKey === placementKey
  ) {
    return placement.threads;
  }
  const previousOrder =
    placementKey !== undefined && placement.placementKey === placementKey
      ? placement.threads.map((thread) => thread.root.entryId)
      : undefined;
  const threads = groupLedgerThreads(entries, previousOrder);
  setPlacement({ placementKey, entries, threads });
  return threads;
}

function LoadMoreFooter({
  loadingMore,
  loadMoreError,
  onLoadMore,
  loadMoreTestId,
}: {
  readonly loadingMore: boolean;
  readonly loadMoreError: string | null;
  readonly onLoadMore: () => void;
  readonly loadMoreTestId: string;
}): JSX.Element {
  return (
    <div className="flex flex-col items-start gap-1 px-2 pb-2">
      <ErrorBanner
        errorSource="load-more-footer"
        className="self-stretch"
        error={loadMoreError}
      />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid={loadMoreTestId}
        aria-disabled={loadingMore || undefined}
        aria-busy={loadingMore}
        onClick={loadingMore ? undefined : onLoadMore}
      >
        <BusyLabel busy={loadingMore} busyText="Showing more entries…">
          {loadMoreError === null ? 'Show more entries' : 'Try again'}
        </BusyLabel>
      </Button>
    </div>
  );
}

export const LedgerThreadList = memo(function LedgerThreadList({
  entries,
  actors,
  density,
  now,
  timeField = 'createdAt',
  placementKey,
  openEntry,
  onToggleOpen,
  onOpenFile,
  onShowEntry,
  rowDetails,
  entrySlots,
  corrections,
  pinnedEntry,
  composer,
  hasMore,
  loadingMore,
  loadMoreError,
  onLoadMore,
  loadMoreTestId = 'ledger-load-more',
  scrollElement,
}: LedgerThreadListProps): JSX.Element {
  const context = useMemo<LedgerEntryPostContext>(
    () => ({
      actors,
      density,
      now,
      timeField,
      onOpenFile,
      onToggleOpen,
      ...(onShowEntry === undefined ? {} : { onShowEntry }),
    }),
    [actors, density, now, timeField, onOpenFile, onToggleOpen, onShowEntry],
  );
  const threads = useLedgerThreadPlacement(entries, placementKey);
  const pinnedThread =
    useMemo<LedgerThread<LedgerEntrySearchItem> | null>(() => {
      if (
        pinnedEntry === undefined ||
        pinnedEntry === null ||
        entries.some((entry) => entry.entryId === pinnedEntry.entryId)
      ) {
        return null;
      }
      return {
        root: pinnedEntry,
        corrections: [],
        orphan: pinnedEntry.supersedesEntryId !== undefined,
      };
    }, [entries, pinnedEntry]);
  const makeThread = useCallback(
    (
      thread: LedgerThread<LedgerEntrySearchItem>,
      pinned?: boolean,
    ): JSX.Element => (
      <LedgerEntryThread
        key={thread.root.entryId}
        thread={thread}
        context={context}
        rowDetails={rowDetails}
        entrySlots={entrySlots}
        openEntry={threadOwnsEntry(thread, openEntry) ? openEntry : null}
        correctionBox={corrections?.get(thread.root.entryId)}
        pinned={pinned}
      />
    ),
    [context, rowDetails, entrySlots, openEntry, corrections],
  );
  const windowedIn =
    threads.length > LEDGER_THREAD_LIST_VIRTUALIZED_THRESHOLD
      ? scrollElement
      : undefined;

  return (
    <div
      data-testid="ledger-entry-list"
      data-entry-count={entries.length}
      data-virtualized={windowedIn === undefined ? undefined : 'true'}
      className="flex flex-col"
    >
      {composer}
      {pinnedThread !== null && (
        <div className="border-b border-line-base">
          {makeThread(pinnedThread, true)}
        </div>
      )}
      {windowedIn === undefined ? (
        <div className="flex flex-col">
          {threads.map((thread, index) => (
            <div
              key={thread.root.entryId}
              className={
                index < threads.length - 1
                  ? 'border-b border-line-base'
                  : undefined
              }
            >
              {makeThread(thread)}
            </div>
          ))}
        </div>
      ) : (
        <VirtualizedThreads
          threads={threads}
          scrollElement={windowedIn}
          renderThread={makeThread}
          openEntry={openEntry}
        />
      )}
      {(hasMore || loadMoreError !== null) && (
        <LoadMoreFooter
          loadingMore={loadingMore}
          loadMoreError={loadMoreError}
          onLoadMore={onLoadMore}
          loadMoreTestId={loadMoreTestId}
        />
      )}
    </div>
  );
});
