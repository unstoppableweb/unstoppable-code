import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from '@tanstack/react-virtual';
import {
  Component,
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type AriaRole,
  type FocusEvent,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import { useScrollMargin } from '../../use-scroll-margin';
import { SidebarList, type SidebarListRowGap } from './SidebarList';

/**
 * A windowed list with more rows than this renders only the rows near the
 * viewport (CAN-8060). Every rendered row costs the window style, layout and
 * paint work on each frame whether or not it is on screen: a paired computer
 * with 200 tasks stalled the window for 100 to 200 ms while a local chat
 * streamed. A shorter one keeps every row in range, so a list that grows or
 * shrinks past this never remounts its rows (CAN-8077).
 */
const WINDOWED_SIDEBAR_ROWS_MIN = 30;

/**
 * A row's height until it's measured: a worktree row's, as measured on
 * desktop (50 px). The estimate never changes, so measuring a row never
 * lays out the rows that aren't measured again; the list's height is
 * approximate until they are, as in any virtualized list.
 */
const ESTIMATED_ROW_HEIGHT_PX = 50;
const OVERSCAN_ROWS = 10;
/**
 * The overscan also stops this far either side of the viewport, so rows
 * much taller than one (whole groups) don't mount ten deep, even in a list
 * whose every row is a group.
 */
const OVERSCAN_PX = 320;
const ROW_GAP_PX: Record<SidebarListRowGap, number> = {
  none: 0,
  hairline: 1,
  thin: 2,
};

/** A row's place in the whole list, for assistive technology. */
export interface SidebarRowListPosition {
  readonly setSize: number;
  readonly posInSet: number;
}

export interface SidebarRowsListProps {
  /** One stable key per row, in order. */
  readonly rowKeys: readonly string[];
  /** A windowed list passes each row's place in the whole list. */
  readonly renderRow: (
    index: number,
    position?: SidebarRowListPosition,
  ) => ReactNode;
  /**
   * Render only the rows near the viewport once there are more than 30. A
   * host passes the same value for as long as the list is mounted.
   */
  readonly windowed: boolean;
  /**
   * Rows a windowed list renders wherever it is scrolled: the selected row,
   * and a row waiting to be revealed, which then scrolls itself into view.
   */
  readonly keepRenderedKeys: readonly string[];
  /**
   * How many rows the list holds, when a row of it holds several (a whole
   * group): the 30-row threshold counts these. Defaults to one a key.
   */
  readonly rowCount?: number;
  /**
   * Render every row, as a short list does, while the host needs them all
   * placed at their measured heights (a row being revealed). Nothing
   * remounts either way, and the heights measured stay when it windows again.
   */
  readonly renderAll?: boolean;
  /** The list's role: `presentation` for rows that are not a list's items. */
  readonly role?: AriaRole;
  readonly rowGap: SidebarListRowGap;
  readonly className?: string;
}

function findScrollableAncestor(element: HTMLElement): HTMLElement | null {
  const view = element.ownerDocument.defaultView;
  if (view === null) return null;
  for (
    let ancestor = element.parentElement;
    ancestor !== null;
    ancestor = ancestor.parentElement
  ) {
    const overflowY = view.getComputedStyle(ancestor).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return ancestor;
  }
  return null;
}

/** The list's own child holding `element`, and that child's row index. */
function rowIndexOf(list: HTMLElement, element: EventTarget): number {
  let child = element instanceof Node ? element : null;
  while (child !== null && child.parentNode !== list) child = child.parentNode;
  if (!(child instanceof HTMLElement)) return -1;
  const windowedIndex = child.dataset['index'];
  return windowedIndex === undefined
    ? Array.prototype.indexOf.call(list.children, child)
    : Number(windowedIndex);
}

/**
 * A sidebar list's rows: all of them, or, windowed, those near the viewport.
 * The focused row stays rendered, as does a row whose own dialog has focus.
 */
export function SidebarRowsList({
  rowKeys,
  renderRow,
  windowed,
  keepRenderedKeys,
  rowCount,
  renderAll = false,
  role = 'list',
  rowGap,
  className,
}: SidebarRowsListProps): JSX.Element {
  const listRef = useRef<HTMLDivElement>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  // What had focus: a control removed from a row that stays fires no blur.
  const focusedElementRef = useRef<Element | null>(null);
  // Focus in a row's own dialog (Set label), which portals out of the list
  // but still reaches it as the row's React child: the row stays focused.
  const dialogFocusRef = useRef(false);
  const handleFocus = (event: FocusEvent<HTMLDivElement>): void => {
    dialogFocusRef.current =
      event.target instanceof Node &&
      !event.currentTarget.contains(event.target);
    if (dialogFocusRef.current) return;
    const key = rowKeys[rowIndexOf(event.currentTarget, event.target)];
    if (key === undefined) return;
    focusedElementRef.current = event.target;
    setFocusedKey(key);
  };
  const handleBlur = (event: FocusEvent<HTMLDivElement>): void => {
    const { target, currentTarget: list } = event;
    if (target instanceof Node && !list.contains(target))
      dialogFocusRef.current = false;
    // Decided once the change that blurred it is done.
    queueMicrotask(() => {
      if (!target.isConnected || dialogFocusRef.current) return;
      if (!list.contains(list.ownerDocument.activeElement)) setFocusedKey(null);
    });
  };
  // A row that leaves the list, or a focused control removed from its row,
  // takes the focus with it.
  useLayoutEffect(() => {
    if (focusedKey === null) return;
    if (
      !rowKeys.includes(focusedKey) ||
      (!dialogFocusRef.current &&
        focusedElementRef.current?.isConnected === false)
    )
      setFocusedKey(null);
  });

  if (!windowed) {
    return (
      <SidebarList
        ref={listRef}
        role={role}
        className={className}
        rowGap={rowGap}
        onFocus={handleFocus}
        onBlur={handleBlur}
      >
        {rowKeys.map((_, index) => renderRow(index))}
      </SidebarList>
    );
  }
  return (
    <WindowedRows
      listRef={listRef}
      rowKeys={rowKeys}
      renderRow={renderRow}
      keepRenderedKeys={keepRenderedKeys}
      rowCount={rowCount ?? rowKeys.length}
      renderAll={renderAll}
      role={role}
      focusedKey={focusedKey}
      onPortalFocus={setFocusedKey}
      rowGap={rowGap}
      className={className}
      onFocus={handleFocus}
      onBlur={handleBlur}
    />
  );
}

interface WindowedRowsProps {
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly rowKeys: readonly string[];
  readonly renderRow: SidebarRowsListProps['renderRow'];
  readonly keepRenderedKeys: readonly string[];
  readonly rowCount: number;
  readonly renderAll: boolean;
  readonly role: AriaRole;
  readonly focusedKey: string | null;
  readonly rowGap: SidebarListRowGap;
  readonly className: string | undefined;
  readonly onFocus: (event: FocusEvent<HTMLDivElement>) => void;
  readonly onBlur: (event: FocusEvent<HTMLDivElement>) => void;
  /**
   * Focus went into a row's own portal (a menu or dialog) straight from
   * outside the row: React still brings it through the row.
   */
  readonly onPortalFocus: (key: string) => void;
}

/**
 * Renders every row of a list of up to 30. A longer one renders the rows
 * near the sidebar scroller's viewport, plus the first and last rows, the
 * focused row and its neighbours, and `keepRenderedKeys`, so Tab and
 * Shift+Tab walk every row and can enter the list from either end. Without a
 * scrollable ancestor it renders every row.
 */
function WindowedRows({
  listRef,
  rowKeys,
  renderRow,
  keepRenderedKeys,
  rowCount,
  renderAll,
  role,
  focusedKey,
  rowGap,
  className,
  onFocus,
  onBlur,
  onPortalFocus,
}: WindowedRowsProps): JSX.Element {
  // `undefined` until the first layout pass has looked for the scroller.
  const [scrollElement, setScrollElement] = useState<
    HTMLElement | null | undefined
  >(undefined);
  useLayoutEffect(() => {
    const list = listRef.current;
    setScrollElement(list === null ? null : findScrollableAncestor(list));
  }, [listRef]);
  const scrollMargin = useScrollMargin(listRef, scrollElement ?? null);
  const count = rowKeys.length;
  const focusedIndex = focusedKey === null ? -1 : rowKeys.indexOf(focusedKey);
  const keptIndexes = keepRenderedKeys
    .map((key) => rowKeys.indexOf(key))
    .filter((index) => index >= 0)
    .join(',');
  // The rows rendered wherever the list is scrolled: all of a short list's.
  const short = renderAll || rowCount <= WINDOWED_SIDEBAR_ROWS_MIN;
  const alwaysRendered = useMemo(() => {
    if (short) return new Set(Array.from({ length: count }, (_, i) => i));
    const indexes = new Set([0, count - 1]);
    if (focusedIndex >= 0) {
      indexes.add(focusedIndex - 1);
      indexes.add(focusedIndex);
      indexes.add(focusedIndex + 1);
    }
    for (const kept of keptIndexes === '' ? [] : keptIndexes.split(','))
      indexes.add(Number(kept));
    return indexes;
  }, [short, count, focusedIndex, keptIndexes]);
  // The rows the viewport shows, as the virtualizer last saw them.
  const visibleRef = useRef({ start: 0, end: -1 });
  const rangeExtractor = useCallback(
    (range: Range): number[] => {
      visibleRef.current = { start: range.startIndex, end: range.endIndex };
      return [...new Set([...defaultRangeExtractor(range), ...alwaysRendered])]
        .filter((index) => index >= 0 && index < range.count)
        .sort((a, b) => a - b);
    },
    [alwaysRendered],
  );
  const getItemKey = useCallback(
    (index: number): string => rowKeys[index] ?? String(index),
    [rowKeys],
  );
  const virtualizer = useVirtualizer({
    count,
    // Started only once the scroller is known, from where it is scrolled:
    // a list that starts windowing must not move the sidebar.
    enabled: scrollElement instanceof HTMLElement,
    initialOffset: (): number => scrollElement?.scrollTop ?? 0,
    getScrollElement: (): HTMLElement | null => scrollElement ?? null,
    estimateSize: (): number => ESTIMATED_ROW_HEIGHT_PX,
    getItemKey,
    overscan: OVERSCAN_ROWS,
    gap: ROW_GAP_PX[rowGap],
    scrollMargin,
    rangeExtractor,
  });
  const viewportTop = virtualizer.scrollOffset ?? 0;
  const viewportBottom = viewportTop + (virtualizer.scrollRect?.height ?? 0);
  const items = virtualizer.getVirtualItems().filter(
    (item) =>
      alwaysRendered.has(item.index) ||
      // The rows next to the visible ones, wherever the last render left
      // the viewport: scrolling inside one tall row renders nothing new.
      (item.index >= visibleRef.current.start - 1 &&
        item.index <= visibleRef.current.end + 1) ||
      (item.end >= viewportTop - OVERSCAN_PX &&
        item.start <= viewportBottom + OVERSCAN_PX),
  );

  if (scrollElement === null) {
    return (
      <SidebarList
        ref={listRef}
        role={role}
        className={className}
        rowGap={rowGap}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        {rowKeys.map((_, index) =>
          renderRow(index, { setSize: count, posInSet: index + 1 }),
        )}
      </SidebarList>
    );
  }
  return (
    <SidebarList
      ref={listRef}
      role={role}
      className={className === undefined ? 'relative' : `${className} relative`}
      style={{
        // Until the scroller is known, the rows' estimated height, so the
        // sidebar's scroll position has room to stay where it is.
        height:
          scrollElement === undefined
            ? count * ESTIMATED_ROW_HEIGHT_PX +
              Math.max(0, count - 1) * ROW_GAP_PX[rowGap]
            : virtualizer.getTotalSize(),
      }}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {scrollElement === undefined
        ? null
        : items.map((item) => (
            <div
              key={item.key}
              ref={virtualizer.measureElement}
              data-index={item.index}
              onFocus={(event): void => {
                if (
                  event.target instanceof Node &&
                  !event.currentTarget.contains(event.target)
                )
                  onPortalFocus(String(item.key));
              }}
              // `top`, not a transform: the desktop rail finds the selected
              // row by its offsetTop, which a transform would not move.
              className="absolute inset-x-0"
              style={{ top: item.start - scrollMargin }}
            >
              {renderRow(item.index, {
                setSize: count,
                posInSet: item.index + 1,
              })}
            </div>
          ))}
    </SidebarList>
  );
}

/** One block of a grouped list: a group, or a run of ungrouped rows. */
export interface SidebarGroupedRowsBlock {
  readonly key: string;
  /** A group's header, a focus stop; a run of ungrouped rows has none. */
  readonly header: boolean;
  /** One stable key per row unit (a row and its stacked rows), in order. */
  readonly unitKeys: readonly string[];
}

export interface SidebarGroupedRowsListProps {
  readonly blocks: readonly SidebarGroupedRowsBlock[];
  /** A block's chrome (its header, drop zones), holding `content`. */
  readonly renderBlock: (blockIndex: number, content: ReactNode) => ReactNode;
  readonly renderUnit: (blockIndex: number, unitIndex: number) => ReactNode;
  /**
   * Blocks (by block key) and units (by unit key) a long list renders
   * wherever it is scrolled. A unit's block always renders with it.
   */
  readonly keepRenderedKeys: readonly string[];
  /** Render every unit, as a short list does (see `SidebarRowsList`). */
  readonly renderAll?: boolean;
  /** Space between blocks. */
  readonly rowGap: SidebarListRowGap;
  /** Space between the units inside one block. */
  readonly itemGap: SidebarListRowGap;
  readonly className?: string;
}

/** A group header above its rows, until measured: `SidebarItemGroup`'s. */
const ESTIMATED_GROUP_HEAD_PX = 33;
const ESTIMATED_GROUP_TAIL_PX = 4;

interface GroupedItem {
  readonly kind: 'head' | 'unit' | 'tail' | 'gap';
  readonly block: number;
  /** The unit's place in its block; -1 for a head, tail or gap. */
  readonly unit: number;
  readonly key: string;
  /** A row or a group's header, which Tab reaches. */
  readonly focusStop: boolean;
}

function groupedItems(
  blocks: readonly SidebarGroupedRowsBlock[],
): readonly GroupedItem[] {
  return blocks.flatMap((block, blockIndex): GroupedItem[] => [
    {
      kind: 'head',
      block: blockIndex,
      unit: -1,
      key: `head:${block.key}`,
      focusStop: block.header,
    },
    ...block.unitKeys.map(
      (key, unitIndex): GroupedItem => ({
        kind: 'unit',
        block: blockIndex,
        unit: unitIndex,
        key: `unit:${key}`,
        focusStop: true,
      }),
    ),
    {
      kind: 'tail',
      block: blockIndex,
      unit: -1,
      key: `tail:${block.key}`,
      focusStop: false,
    },
    // The space before the next block, its own item: a block that gains or
    // loses it keeps its measured tail, which no resize would measure again.
    ...(blockIndex < blocks.length - 1
      ? [
          {
            kind: 'gap' as const,
            block: blockIndex,
            unit: -1,
            key: `gap:${block.key}`,
            focusStop: false,
          },
        ]
      : []),
  ]);
}

/** The flat item `element` belongs to: a unit, or else its block's head. */
function groupedIndexOf(list: HTMLElement, element: EventTarget): number {
  if (!(element instanceof Element) || !list.contains(element)) return -1;
  const unit = element.closest<HTMLElement>('[data-index]');
  if (unit !== null && list.contains(unit))
    return Number(unit.dataset['index']);
  const block = element.closest<HTMLElement>('[data-head-index]');
  return block !== null && list.contains(block)
    ? Number(block.dataset['headIndex'])
    : -1;
}

/** Portal focus events an inner item has already taken (see `portalFocus`). */
const claimedPortalFocus = new WeakSet<Event>();

/** Each rendered block's rows, placed, by block key. */
const BlockRowsContext = createContext<ReadonlyMap<string, ReactNode>>(
  new Map(),
);

/**
 * Where a block's chrome holds its rows. The chrome is kept between the
 * list's own renders; the rows reach it through context.
 */
function BlockRows({ blockKey }: { readonly blockKey: string }): ReactNode {
  return useContext(BlockRowsContext).get(blockKey) ?? null;
}

interface GroupedScrollAnchorProps {
  readonly children: ReactNode;
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly scroller: HTMLElement | null | undefined;
  readonly short: boolean;
  readonly items: readonly GroupedItem[];
}

interface GroupedScrollSnapshot {
  readonly scroller: HTMLElement;
  readonly anchor: HTMLElement;
  readonly top: number;
  readonly scrollTop: number;
}

class GroupedScrollAnchor extends Component<GroupedScrollAnchorProps> {
  // Read the old geometry before React changes the rows to normal flow.
  override getSnapshotBeforeUpdate({
    scroller,
    items,
    short: prevShort,
  }: GroupedScrollAnchorProps): GroupedScrollSnapshot | null {
    const { listRef, short } = this.props;
    const list = listRef.current;
    if (prevShort || !short || !scroller || !list) return null;

    const bounds = scroller.getBoundingClientRect();
    const scrollTop = scroller.scrollTop;
    const survivors = new Set(this.props.items.map(({ key }) => key));
    const focused = list.ownerDocument.activeElement;
    const selected = list.querySelector('[data-sidebar-selected-item]');
    let preferred: GroupedScrollSnapshot | null = null;
    let first: GroupedScrollSnapshot | null = null;
    for (const wrapper of list.querySelectorAll<HTMLElement>(
      ':scope > [data-head-index], :scope > [data-head-index] [data-sidebar-block-rows] > [data-index]',
    )) {
      const item =
        items[Number(wrapper.dataset['headIndex'] ?? wrapper.dataset['index'])];
      if (!item?.focusStop || !survivors.has(item.key)) continue;
      const anchor =
        item.kind === 'head'
          ? (wrapper.querySelector<HTMLElement>(
              '[data-sidebar-item-group-header]',
            ) ?? wrapper)
          : wrapper;
      const rect = anchor.getBoundingClientRect();
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
      const snapshot = {
        scroller,
        anchor,
        top: rect.top - bounds.top,
        scrollTop,
      };
      if (anchor.contains(focused)) return snapshot;
      if (anchor.contains(selected)) preferred = snapshot;
      first ??= snapshot;
    }
    return preferred ?? first;
  }

  override componentDidUpdate(
    _props: GroupedScrollAnchorProps,
    _state: unknown,
    snapshot: GroupedScrollSnapshot | null,
  ): void {
    if (!snapshot || !this.props.listRef.current?.contains(snapshot.anchor))
      return;
    const { anchor, scroller, top } = snapshot;
    const maxScrollTop = Math.max(
      0,
      scroller.scrollHeight - scroller.clientHeight,
    );
    const clampedAtBottom =
      scroller.scrollTop < snapshot.scrollTop &&
      scroller.scrollTop >= maxScrollTop - 1;
    if (scroller.scrollTop !== snapshot.scrollTop && !clampedAtBottom) return;
    const delta =
      anchor.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top -
      top;
    if (delta !== 0 && (!clampedAtBottom || delta < 0))
      scroller.scrollTop += delta;
  }

  override render(): ReactNode {
    return this.props.children;
  }
}

function GroupedScrollMargin({
  listRef,
  scroller,
  setMargin,
}: {
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly scroller: HTMLElement;
  readonly setMargin: (margin: number) => void;
}): null {
  const [measured, setMeasured] = useState(false);
  const margin = useScrollMargin(listRef, scroller);
  useLayoutEffect(() => {
    if (measured) setMargin(margin);
    else setMeasured(true);
  }, [measured, margin, setMargin]);
  return null;
}

/**
 * A grouped list windowed by its rows, not its blocks (CAN-8136): one
 * virtualizer runs over every group's head, each of its row units and its
 * tail, so an expanded group of 200 rows renders only the rows near the
 * viewport. A block renders, header included, while any of its items does;
 * its rows sit at their offsets inside its content, which keeps the height of
 * every row. The 30-row threshold counts group headers as rows, so a list of
 * many collapsed groups windows too. Short lists use ordinary flow. Both
 * layouts keep the same keyed rows, including when `renderAll` changes.
 */
export function SidebarGroupedRowsList({
  blocks,
  renderBlock,
  renderUnit,
  keepRenderedKeys,
  renderAll = false,
  rowGap,
  itemGap,
  className,
}: SidebarGroupedRowsListProps): JSX.Element {
  const listRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => groupedItems(blocks), [blocks]);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const focusedElementRef = useRef<Element | null>(null);
  const dialogFocusRef = useRef(false);
  const handleFocus = (event: FocusEvent<HTMLDivElement>): void => {
    dialogFocusRef.current =
      event.target instanceof Node &&
      !event.currentTarget.contains(event.target);
    if (dialogFocusRef.current) return;
    const key = items[groupedIndexOf(event.currentTarget, event.target)]?.key;
    if (key === undefined) return;
    focusedElementRef.current = event.target;
    setFocusedKey(key);
  };
  const handleBlur = (event: FocusEvent<HTMLDivElement>): void => {
    const { target, currentTarget: list } = event;
    if (target instanceof Node && !list.contains(target))
      dialogFocusRef.current = false;
    queueMicrotask(() => {
      if (!target.isConnected || dialogFocusRef.current) return;
      if (!list.contains(list.ownerDocument.activeElement)) setFocusedKey(null);
    });
  };
  useLayoutEffect(() => {
    if (focusedKey === null) return;
    if (
      !items.some((item) => item.key === focusedKey) ||
      (!dialogFocusRef.current &&
        focusedElementRef.current?.isConnected === false)
    )
      setFocusedKey(null);
  });

  const focusStops = items.filter((item) => item.focusStop).length;
  const short = focusStops <= WINDOWED_SIDEBAR_ROWS_MIN;
  const [scroller, setScroller] = useState<HTMLElement | null>();
  const [margin, setMargin] = useState<number>();
  const scrollElement = short || margin === undefined ? undefined : scroller;
  const scrollMargin = margin ?? 0;
  const shortItems = useRef<readonly GroupedItem[] | undefined>(undefined);
  const flowSizes = useRef(new Map<string, number>());
  const itemGapPx = ROW_GAP_PX[itemGap];
  useLayoutEffect(() => {
    const list = listRef.current;
    setScroller(short ? undefined : list && findScrollableAncestor(list));
    if (short) setMargin(undefined);
  }, [short]);
  useLayoutEffect(() => {
    if (short) flowSizes.current.clear();
    const list = listRef.current;
    if (short || scroller !== undefined || !shortItems.current || list === null)
      return;
    const wrappers = list.querySelectorAll<HTMLElement>(
      ':scope > [data-head-index]',
    );
    for (const wrapper of wrappers) {
      const head = Number(wrapper.dataset['headIndex']);
      const header = items[head];
      const units = header && blocks[header.block]?.unitKeys;
      const rows = wrapper.querySelector('[data-sidebar-block-rows]');
      if (!header || !units || rows === null) continue;
      const outer = wrapper.getBoundingClientRect();
      if (outer.height === 0) continue;
      const inner = rows.getBoundingClientRect();
      for (const row of rows.querySelectorAll<HTMLElement>(
        ':scope > [data-index]',
      )) {
        const item = items[Number(row.dataset['index'])];
        if (item === undefined) continue;
        const padding = item.unit < units.length - 1 ? itemGapPx : 0;
        flowSizes.current.set(item.key, row.offsetHeight - padding);
      }
      const tail = items[head + units.length + 1];
      flowSizes.current.set(header.key, inner.top - outer.top);
      if (tail?.kind === 'tail')
        flowSizes.current.set(tail.key, outer.bottom - inner.bottom);
    }
  }, [short, scroller, items, blocks, itemGapPx]);
  const count = items.length;
  const rowGapPx = ROW_GAP_PX[rowGap];
  const focusedIndex =
    focusedKey === null
      ? -1
      : items.findIndex((item) => item.key === focusedKey);
  const kept = new Set(keepRenderedKeys);
  const keptIndexes = items
    .flatMap((item, index) => {
      const block = blocks[item.block];
      if (item.kind === 'unit')
        return kept.has(block?.unitKeys[item.unit] ?? '') ? [index] : [];
      return item.kind === 'head' && kept.has(block?.key ?? '') ? [index] : [];
    })
    .join(',');
  const alwaysRendered = useMemo(() => {
    if (short) return new Set<number>();
    if (renderAll) return new Set(items.map((_, index) => index));
    const stops = items.flatMap((item, index) =>
      item.focusStop ? [index] : [],
    );
    const indexes = new Set<number>();
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (first !== undefined) indexes.add(first);
    if (last !== undefined) indexes.add(last);
    if (focusedIndex >= 0) {
      indexes.add(focusedIndex);
      // Its focus-stop neighbours, so Tab and Shift+Tab leave it either way.
      const before = stops.filter((index) => index < focusedIndex).pop();
      const after = stops.find((index) => index > focusedIndex);
      if (before !== undefined) indexes.add(before);
      if (after !== undefined) indexes.add(after);
    }
    for (const index of keptIndexes === '' ? [] : keptIndexes.split(','))
      indexes.add(Number(index));
    return indexes;
  }, [short, renderAll, items, focusedIndex, keptIndexes]);
  const visibleRef = useRef({ start: 0, end: -1 });
  const rangeExtractor = useCallback(
    (range: Range): number[] => {
      visibleRef.current = { start: range.startIndex, end: range.endIndex };
      return [...new Set([...defaultRangeExtractor(range), ...alwaysRendered])]
        .filter((index) => index >= 0 && index < range.count)
        .sort((a, b) => a - b);
    },
    [alwaysRendered],
  );
  const estimateSize = useCallback(
    (index: number): number => {
      const item = items[index];
      if (item === undefined) return ESTIMATED_ROW_HEIGHT_PX;
      const flowSize = flowSizes.current.get(item.key);
      const grouped = blocks[item.block]?.header === true;
      if (item.kind === 'head')
        return flowSize ?? (grouped ? ESTIMATED_GROUP_HEAD_PX : 0);
      if (item.kind === 'tail')
        return flowSize ?? (grouped ? ESTIMATED_GROUP_TAIL_PX : 0);
      if (item.kind === 'gap') return rowGapPx;
      const units = blocks[item.block]?.unitKeys.length ?? 0;
      return (
        (flowSize ?? ESTIMATED_ROW_HEIGHT_PX) +
        (item.unit < units - 1 ? itemGapPx : 0)
      );
    },
    [items, blocks, rowGapPx, itemGapPx],
  );
  // A unit's size is kept per gap below it: a unit that stops being its
  // block's last gains that gap as padding, and until it is measured again
  // the estimate with the gap stands in, not its gapless size.
  const getItemKey = useCallback(
    (index: number): string => {
      const item = items[index];
      if (item === undefined) return String(index);
      return item.kind === 'unit' &&
        item.unit < (blocks[item.block]?.unitKeys.length ?? 0) - 1
        ? `${item.key}+gap`
        : item.key;
    },
    [items, blocks],
  );
  const virtualizer = useVirtualizer({
    count,
    enabled: scrollElement instanceof HTMLElement,
    initialOffset: (): number => scrollElement?.scrollTop ?? 0,
    getScrollElement: (): HTMLElement | null => scrollElement ?? null,
    estimateSize,
    getItemKey,
    overscan: OVERSCAN_ROWS,
    scrollMargin,
    rangeExtractor,
  });

  // A block's head (its header) and tail (what follows its rows, and the
  // gap to the next block) are measured from the block itself, a frame
  // after it lays out, as rows are.
  const measured = useRef({ virtualizer, items });
  measured.current = { virtualizer, items };
  const blockObserver = useMemo(() => {
    const view = scrollElement?.ownerDocument.defaultView;
    if (view == null || !('ResizeObserver' in view)) return null;
    return new view.ResizeObserver((entries) => {
      const current = measured.current;
      for (const entry of entries) {
        const wrapper = entry.target;
        if (!(wrapper instanceof HTMLElement) || !wrapper.isConnected) continue;
        const head = Number(wrapper.dataset['headIndex']);
        const item = current.items[head];
        const content = wrapper.querySelector('[data-sidebar-block-rows]');
        if (item === undefined || content === null) continue;
        const outer = wrapper.getBoundingClientRect();
        if (outer.height === 0) continue;
        const inner = content.getBoundingClientRect();
        const tail = current.items.findIndex(
          (candidate, index) =>
            index > head &&
            candidate.kind === 'tail' &&
            candidate.block === item.block,
        );
        const sizes: [number, number][] = [
          [head, inner.top - outer.top],
          [tail, outer.bottom - inner.bottom],
        ];
        for (const [index, size] of sizes) {
          const cached = current.virtualizer.measurementsCache[index];
          if (index >= 0 && cached !== undefined && cached.size !== size)
            current.virtualizer.resizeItem(index, size);
        }
      }
    });
  }, [scrollElement]);
  useLayoutEffect(
    () => (): void => blockObserver?.disconnect(),
    [blockObserver],
  );
  const observedBlocks = useRef(new Map<string, HTMLElement>());
  // One ref callback per block, so a render that keeps a block mounted
  // neither unobserves nor observes it again.
  const blockRefs = useRef(
    new Map<string, (element: HTMLDivElement | null) => void>(),
  );
  const blockRef = (
    key: string,
  ): ((element: HTMLDivElement | null) => void) => {
    const existing = blockRefs.current.get(key);
    if (existing !== undefined) return existing;
    const callback = (element: HTMLDivElement | null): void => {
      const previous = observedBlocks.current.get(key);
      if (previous === element) return;
      if (previous !== undefined) blockObserver?.unobserve(previous);
      if (element === null) {
        observedBlocks.current.delete(key);
        blockRefs.current.delete(key);
        return;
      }
      observedBlocks.current.set(key, element);
      blockObserver?.observe(element);
    };
    blockRefs.current.set(key, callback);
    return callback;
  };

  const viewportTop = virtualizer.scrollOffset ?? 0;
  const viewportBottom = viewportTop + (virtualizer.scrollRect?.height ?? 0);
  const rendered = virtualizer
    .getVirtualItems()
    .filter(
      (item) =>
        alwaysRendered.has(item.index) ||
        (item.index >= visibleRef.current.start - 1 &&
          item.index <= visibleRef.current.end + 1) ||
        (item.end >= viewportTop - OVERSCAN_PX &&
          item.start <= viewportBottom + OVERSCAN_PX),
    );
  const transitionKeys =
    !short && scroller !== null && rendered.length === 0 && shortItems.current
      ? new Set([
          ...shortItems.current.map((item) => item.key),
          ...keepRenderedKeys.flatMap((key) => [`head:${key}`, `unit:${key}`]),
        ])
      : undefined;
  const flow = short || scroller === null || transitionKeys !== undefined;
  useLayoutEffect(() => {
    if (short) {
      shortItems.current = items;
      virtualizer.elementsCache.clear();
    } else if (!flow) shortItems.current = undefined;
  }, [flow, items, short, virtualizer]);
  const renderedUnits = new Map<number, number[]>();
  const indexes = transitionKeys
    ? items.flatMap((item, index) =>
        index === focusedIndex || transitionKeys.has(item.key) ? [index] : [],
      )
    : flow
      ? items.keys()
      : rendered.map((item) => item.index);
  for (const index of indexes) {
    const item = items[index];
    if (item === undefined) continue;
    const units = renderedUnits.get(item.block) ?? [];
    if (item.kind === 'unit') units.push(index);
    renderedUnits.set(item.block, units);
  }

  // A row's element and a block's chrome are kept for as long as the host's
  // render functions are the same ones, so a render that only moves the
  // window (a scroll, a measurement) re-renders neither: React skips an
  // element it has already rendered. A host render brings new functions.
  const elementCache = useRef({
    renderBlock,
    renderUnit,
    blocks: new Map<string, ReactNode>(),
    units: new Map<string, ReactNode>(),
  });
  if (
    elementCache.current.renderBlock !== renderBlock ||
    elementCache.current.renderUnit !== renderUnit
  )
    elementCache.current = {
      renderBlock,
      renderUnit,
      blocks: new Map(),
      units: new Map(),
    };
  const unitNode = (blockIndex: number, unitIndex: number): ReactNode => {
    const key = blocks[blockIndex]?.unitKeys[unitIndex] ?? '';
    const cached = elementCache.current.units.get(key);
    if (cached !== undefined) return cached;
    const node = renderUnit(blockIndex, unitIndex);
    elementCache.current.units.set(key, node);
    return node;
  };
  const blockNode = (blockIndex: number): ReactNode => {
    const key = blocks[blockIndex]?.key ?? '';
    const cached = elementCache.current.blocks.get(key);
    if (cached !== undefined) return cached;
    const node = renderBlock(blockIndex, <BlockRows blockKey={key} />);
    elementCache.current.blocks.set(key, node);
    return node;
  };
  // Focus entering a row's portal (a menu or dialog) reaches the row first,
  // then its block: the innermost item claims it, so the row stays focused.
  const portalFocus =
    (key: string) =>
    (event: FocusEvent<HTMLDivElement>): void => {
      if (
        !(event.target instanceof Node) ||
        event.currentTarget.contains(event.target) ||
        claimedPortalFocus.has(event.nativeEvent)
      )
        return;
      claimedPortalFocus.add(event.nativeEvent);
      setFocusedKey(key);
    };
  const unitPadding = (block: number, unit: number): number =>
    unit < (blocks[block]?.unitKeys.length ?? 0) - 1 ? itemGapPx : 0;

  const measurements = virtualizer.measurementsCache;
  const placedBlocks: {
    readonly blockIndex: number;
    readonly key: string;
    readonly headIndex: number;
    readonly top: number;
  }[] = [];
  const blockRows = new Map<string, ReactNode>();
  for (const [blockIndex, unitIndexes] of renderedUnits) {
    const block = blocks[blockIndex];
    const headIndex = items.findIndex(
      (item) => item.kind === 'head' && item.block === blockIndex,
    );
    const head = measurements[headIndex];
    if (block === undefined || (!flow && head === undefined)) continue;
    const firstUnit = measurements[headIndex + 1];
    const lastUnit = measurements[headIndex + block.unitKeys.length];
    const contentTop = head?.end ?? 0;
    const contentHeight =
      block.unitKeys.length === 0 || lastUnit === undefined
        ? 0
        : lastUnit.end - (firstUnit?.start ?? contentTop);
    placedBlocks.push({
      blockIndex,
      key: block.key,
      headIndex,
      top: (head?.start ?? 0) - scrollMargin,
    });
    blockRows.set(
      block.key,
      <div
        data-sidebar-block-rows=""
        className="relative"
        style={flow ? undefined : { height: contentHeight }}
      >
        {unitIndexes.map((index) => {
          const item = items[index];
          const unit = measurements[index];
          if (item === undefined || (!flow && unit === undefined)) return null;
          return (
            <div
              key={item.key}
              ref={flow ? undefined : virtualizer.measureElement}
              data-index={index}
              onFocus={portalFocus(item.key)}
              className={flow ? 'relative' : 'absolute inset-x-0'}
              style={{
                top:
                  flow || unit === undefined
                    ? undefined
                    : unit.start - contentTop,
                paddingBottom: unitPadding(blockIndex, item.unit),
              }}
            >
              {unitNode(blockIndex, item.unit)}
            </div>
          );
        })}
      </div>,
    );
  }
  const list = (
    <SidebarList
      ref={listRef}
      role="presentation"
      className={className === undefined ? 'relative' : `${className} relative`}
      rowGap={rowGap}
      style={{
        height: flow
          ? undefined
          : scrollElement === undefined
            ? items.reduce((sum, _, index) => sum + estimateSize(index), 0)
            : virtualizer.getTotalSize(),
      }}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      {!short && scroller && (
        <GroupedScrollMargin
          listRef={listRef}
          scroller={scroller}
          setMargin={setMargin}
        />
      )}
      <BlockRowsContext.Provider value={blockRows}>
        {!flow && scrollElement === undefined
          ? null
          : placedBlocks.map(({ blockIndex, key, headIndex, top }) => (
              <div
                key={key}
                ref={flow ? undefined : blockRef(key)}
                data-head-index={headIndex}
                onFocus={portalFocus(`head:${key}`)}
                // `top`, not a transform: the desktop rail finds the selected
                // row by its offsetTop, which a transform would not move.
                className={flow ? 'relative' : 'absolute inset-x-0'}
                style={flow ? undefined : { top }}
              >
                {blockNode(blockIndex)}
              </div>
            ))}
      </BlockRowsContext.Provider>
    </SidebarList>
  );
  return (
    <GroupedScrollAnchor
      scroller={scrollElement}
      items={items}
      listRef={listRef}
      short={short}
    >
      {list}
    </GroupedScrollAnchor>
  );
}
