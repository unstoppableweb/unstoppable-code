import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from '@tanstack/react-virtual';
import {
  useCallback,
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
