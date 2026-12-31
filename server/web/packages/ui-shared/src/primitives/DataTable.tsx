import { OverlayScrollArea } from './OverlayScrollArea';
import { Tooltip } from './Tooltip';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { ArrowUpIcon, QuestionMarkIcon } from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { Skeleton, SKELETON_KEEP } from './Skeleton';
import { EmptyStateRow } from './StatusBlocks';

export type DataTableAlign = 'left' | 'center' | 'right';
export type DataTableTone = 'primary' | 'secondary' | 'tertiary' | 'success';
export type DataTableOverflow = 'nowrap' | 'truncate' | 'wrap';
export type DataTableBreakpoint = 'sm' | 'md' | 'lg' | 'xl';
export type DataTableSortDirection = 'asc' | 'desc';
export type DataTableVerticalAlign = 'middle' | 'top';
export type DataTableReplay = 'block' | 'mask';

export type DataTableAppearance = 'card' | 'plain' | 'compact';

const DataTableAppearanceContext = createContext<DataTableAppearance>('card');

const CELL_INSET_CLASS: Record<DataTableAppearance, string> = {
  card: 'px-3',
  plain: 'pl-3 first:pl-2 last:pr-2',
  compact: 'pl-3 first:pl-2 last:pr-2',
};

const PLAIN_HEAD_HEIGHT_PX = 28;

const REPLAY_CLASS: Record<DataTableReplay, string> = {
  block: REPLAY_BLOCK_CLASS,
  mask: REPLAY_MASK_CLASS,
};

export interface DataTableSort {
  readonly key: string;
  readonly direction: DataTableSortDirection;
}

const TEXT_ALIGN_CLASS: Record<DataTableAlign, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

const TONE_CLASS: Record<DataTableTone, string> = {
  primary: 'fg-primary',
  secondary: 'fg-secondary',
  tertiary: 'fg-tertiary',
  success: 'fg-success',
};

const OVERFLOW_CLASS: Record<DataTableOverflow, string> = {
  nowrap: 'whitespace-nowrap',
  truncate: 'max-w-0 truncate',
  wrap: 'break-words text-pretty',
};

const SHOW_FROM_CLASS: Record<DataTableBreakpoint, string> = {
  sm: 'hidden sm:table-cell',
  md: 'hidden md:table-cell',
  lg: 'hidden lg:table-cell',
  xl: 'hidden xl:table-cell',
};

const SHOW_FROM_CONTAINER_CLASS: Record<DataTableBreakpoint, string> = {
  sm: 'hidden @[36rem]/data-table:table-cell',
  md: 'hidden @[42rem]/data-table:table-cell',
  lg: 'hidden @[48rem]/data-table:table-cell',
  xl: 'hidden @[60rem]/data-table:table-cell',
};

const HIDE_FROM_CLASS: Record<DataTableBreakpoint, string> = {
  sm: 'sm:hidden',
  md: 'md:hidden',
  lg: 'lg:hidden',
  xl: 'xl:hidden',
};

const HIDE_FROM_CONTAINER_CLASS: Record<DataTableBreakpoint, string> = {
  sm: '@[36rem]/data-table:hidden',
  md: '@[42rem]/data-table:hidden',
  lg: '@[48rem]/data-table:hidden',
  xl: '@[60rem]/data-table:hidden',
};

export type DataTableBreakpoints = 'viewport' | 'container';

const DataTableBreakpointsContext =
  createContext<DataTableBreakpoints>('viewport');

function useShowFromClass(
  showFrom: DataTableBreakpoint | undefined,
): string | undefined {
  const breakpoints = useContext(DataTableBreakpointsContext);
  if (showFrom === undefined) return undefined;
  return breakpoints === 'container'
    ? SHOW_FROM_CONTAINER_CLASS[showFrom]
    : SHOW_FROM_CLASS[showFrom];
}

export function useDataTableHideFrom(breakpoint: DataTableBreakpoint): string {
  const breakpoints = useContext(DataTableBreakpointsContext);
  return breakpoints === 'container'
    ? HIDE_FROM_CONTAINER_CLASS[breakpoint]
    : HIDE_FROM_CLASS[breakpoint];
}

const VERTICAL_ALIGN_CLASS: Record<DataTableVerticalAlign, string> = {
  middle: 'align-middle',
  top: 'align-top [&>td]:py-2 [&>th]:py-2',
};

const ARIA_SORT: Record<DataTableSortDirection, 'ascending' | 'descending'> = {
  asc: 'ascending',
  desc: 'descending',
};

function joinClasses(
  ...classes: ReadonlyArray<string | false | undefined>
): string {
  return classes.filter(Boolean).join(' ');
}

export interface DataTableFrameProps {
  readonly caption?: string;
  readonly layout?: 'auto' | 'fixed';
  readonly appearance?: DataTableAppearance;
  readonly minWidth?: string;
  readonly maxHeight?: string;
  readonly breakpoints?: DataTableBreakpoints;
  readonly fill?: boolean;
  readonly scrollRef?: RefObject<HTMLDivElement | null>;
  readonly busy?: boolean;
  readonly testId?: string;
  readonly className?: string;
  readonly children: ReactNode;
}

type FrameOverflow = 'none' | 'start' | 'end' | 'both';

function readFrameOverflow(frame: HTMLElement): FrameOverflow {
  const hidden = frame.scrollWidth - frame.clientWidth;
  if (hidden <= 1) return 'none';
  const before = frame.scrollLeft > 1;
  const after = frame.scrollLeft < hidden - 1;
  if (before && after) return 'both';
  return before ? 'start' : 'end';
}

export function DataTableFrame({
  caption,
  layout = 'auto',
  appearance = 'card',
  minWidth,
  maxHeight,
  breakpoints = 'viewport',
  fill = false,
  scrollRef,
  busy,
  testId,
  className,
  children,
}: DataTableFrameProps): JSX.Element {
  const ownRef = useRef<HTMLDivElement>(null);
  const frameRef = scrollRef ?? ownRef;
  const [overflow, setOverflow] = useState<FrameOverflow>('none');
  useEffect((): (() => void) | undefined => {
    const frame = frameRef.current;
    if (frame === null) return undefined;
    const update = (): void => setOverflow(readFrameOverflow(frame));
    update();
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(update);
    observer?.observe(frame);
    const tableElement = frame.querySelector('table');
    if (tableElement) observer?.observe(tableElement);
    frame.addEventListener('scroll', update, { passive: true });
    return (): void => {
      observer?.disconnect();
      frame.removeEventListener('scroll', update);
    };
  }, [frameRef]);
  const table = (
    <table
      aria-busy={busy === true ? true : undefined}
      style={minWidth === undefined ? undefined : { minWidth }}
      className={joinClasses(
        'w-full border-collapse',
        appearance === 'compact' ? 'text-xs' : 'text-s',
        layout === 'fixed' && 'table-fixed',
      )}
    >
      {caption === undefined ? null : (
        <caption className="sr-only">{caption}</caption>
      )}
      <DataTableAppearanceContext.Provider value={appearance}>
        <DataTableBreakpointsContext.Provider value={breakpoints}>
          {children}
        </DataTableBreakpointsContext.Provider>
      </DataTableAppearanceContext.Provider>
    </table>
  );
  if (appearance !== 'card') {
    return (
      <div
        data-testid={testId}
        className={joinClasses(
          '-mx-2 min-w-0',
          breakpoints === 'container' && '@container/data-table',
          fill && 'flex min-h-0 flex-1 flex-col',
          className,
        )}
      >
        <OverlayScrollArea
          viewportRef={frameRef}
          className={fill ? 'min-h-0 flex-1' : undefined}
          viewportClassName={
            fill
              ? 'h-full [&:has(thead.sticky)]:scroll-pt-7'
              : '[&:has(thead.sticky)]:scroll-pt-7'
          }
          viewportProps={
            maxHeight === undefined ? undefined : { style: { maxHeight } }
          }
          railClassName={appearance === 'compact' ? '-right-2' : '-right-1'}
          edgeFadeSize={16}
          edgeFadeTopInset={PLAIN_HEAD_HEIGHT_PX}
        >
          {table}
        </OverlayScrollArea>
      </div>
    );
  }
  const scrollable = overflow !== 'none';
  return (
    <div
      data-testid={testId}
      className={joinClasses(
        'min-w-0 overflow-hidden rounded-xl border border-line-base bg-base bg-clip-padding',
        breakpoints === 'container' && '@container/data-table',
        fill && 'flex min-h-0 flex-1 flex-col',
        className,
      )}
    >
      <OverlayScrollArea
        viewportRef={frameRef}
        className={fill ? 'min-h-0 flex-1' : undefined}
        viewportProps={{
          ...(scrollable
            ? {
                role: 'region',
                'aria-label': caption ?? 'Table',
                tabIndex: 0,
                'data-overflow': overflow,
              }
            : {}),
          ...(maxHeight === undefined ? {} : { style: { maxHeight } }),
        }}
        viewport="table"
        viewportClassName="[&:has(thead.sticky)]:scroll-pt-8"
        thumbEndInset={16}
      >
        {table}
      </OverlayScrollArea>
    </div>
  );
}

export interface DataTableColumnGroup {
  readonly label: string;
  readonly span: number;
}

export interface DataTableHeadProps {
  readonly groups?: ReadonlyArray<DataTableColumnGroup>;
  readonly sticky?: boolean;
  readonly children: ReactNode;
}

const HEAD_ROW_CLASS = 'h-8 bg-secondary text-xs font-medium fg-secondary';
const PLAIN_HEAD_ROW_CLASS =
  'data-table-plain-head h-7 text-xs font-medium fg-tertiary';

export function DataTableHead({
  groups,
  sticky = false,
  children,
}: DataTableHeadProps): JSX.Element {
  const appearance = useContext(DataTableAppearanceContext);
  let stickyClassName: string | undefined;
  if (sticky) {
    stickyClassName =
      appearance !== 'card'
        ? 'sticky top-0 z-1 bg-quaternary'
        : 'sticky top-0 z-1';
  }
  return (
    <thead {...SKELETON_KEEP} className={stickyClassName}>
      {groups !== undefined && groups.length > 0 ? (
        <tr className={`${HEAD_ROW_CLASS} border-b border-line-base`}>
          {groups.map((group, index) => (
            <th
              key={`${group.label}-${String(index)}`}
              scope="colgroup"
              colSpan={group.span}
              className="whitespace-nowrap px-3 text-left font-medium"
            >
              {group.label}
            </th>
          ))}
        </tr>
      ) : null}
      <tr
        className={
          appearance !== 'card' ? PLAIN_HEAD_ROW_CLASS : HEAD_ROW_CLASS
        }
      >
        {children}
      </tr>
    </thead>
  );
}

export interface DataTableHeaderSort {
  readonly direction: DataTableSortDirection | null;
  readonly onToggle: () => void;
  readonly testId?: string;
}

export interface DataTableHeaderCellProps {
  readonly align?: DataTableAlign;
  readonly width?: string;
  readonly minWidth?: string;
  readonly showFrom?: DataTableBreakpoint;
  readonly labelHidden?: boolean;
  readonly tooltip?: string;
  readonly sort?: DataTableHeaderSort;
  readonly hint?: ReactNode;
  readonly testId?: string;
  readonly children: ReactNode;
}

export function DataTableHeaderCell({
  align = 'left',
  width,
  minWidth,
  showFrom,
  labelHidden = false,
  tooltip,
  sort,
  hint,
  testId,
  children,
}: DataTableHeaderCellProps): JSX.Element {
  const appearance = useContext(DataTableAppearanceContext);
  const className = joinClasses(
    'whitespace-nowrap font-medium',
    CELL_INSET_CLASS[appearance],
    TEXT_ALIGN_CLASS[align],
    useShowFromClass(showFrom),
  );
  const style =
    width === undefined && minWidth === undefined
      ? undefined
      : { width, minWidth };
  if (sort === undefined) {
    return (
      <th scope="col" data-testid={testId} style={style} className={className}>
        <span className="inline-flex items-center gap-1">
          <Tooltip label={tooltip} disabled={!tooltip}>
            {labelHidden ? (
              <span className="sr-only">{children}</span>
            ) : (
              children
            )}
          </Tooltip>
          {hint}
        </span>
      </th>
    );
  }
  const { direction } = sort;
  let arrowClassName =
    'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 pointer-coarse:opacity-100';
  if (direction === 'asc') {
    arrowClassName = 'fg-primary';
  } else if (direction === 'desc') {
    arrowClassName = 'rotate-180 fg-primary';
  }
  return (
    <th
      scope="col"
      aria-sort={direction === null ? 'none' : ARIA_SORT[direction]}
      data-testid={testId}
      style={style}
      className={className}
    >
      <span className="inline-flex items-center gap-1">
        <Tooltip label={tooltip} disabled={!tooltip}>
          <button
            type="button"
            data-testid={sort.testId}
            data-sort-direction={direction ?? 'none'}
            onClick={sort.onToggle}
            className={joinClasses(
              "focus-ring group relative inline-flex items-center gap-1 rounded-sm font-medium before:absolute before:inset-0 before:content-[''] hover:fg-primary pointer-coarse:before:-inset-y-3",
              align === 'right' && 'flex-row-reverse',
              direction !== null && 'fg-primary',
            )}
          >
            {children}
            <ArrowUpIcon
              size="xs"
              aria-hidden="true"
              className={`shrink-0 ${arrowClassName}`}
            />
          </button>
        </Tooltip>
        {hint}
      </span>
    </th>
  );
}

export interface DataTableBodyProps {
  readonly testId?: string;
  readonly replay?: DataTableReplay;
  readonly children: ReactNode;
}

export function DataTableBody({
  testId,
  replay,
  children,
}: DataTableBodyProps): JSX.Element {
  return (
    <tbody
      data-testid={testId}
      className={replay === undefined ? undefined : REPLAY_CLASS[replay]}
    >
      {children}
    </tbody>
  );
}

export interface DataTableAttributes {
  readonly [key: `data-${string}`]: string | number | boolean | undefined;
  readonly 'aria-expanded'?: boolean;
  readonly 'aria-label'?: string;
  readonly title?: string;
}

export interface DataTableRowProps extends DataTableAttributes {
  readonly onActivate?: (
    event: MouseEvent<HTMLTableRowElement> | KeyboardEvent<HTMLTableRowElement>,
  ) => void;
  readonly onMouseDown?: (event: MouseEvent<HTMLTableRowElement>) => void;
  readonly activateOnSpace?: boolean;
  readonly selected?: boolean;
  readonly checked?: boolean;
  readonly focusable?: boolean;
  readonly dimmed?: boolean;
  readonly verticalAlign?: DataTableVerticalAlign;
  readonly ref?: Ref<HTMLTableRowElement>;
  readonly children: ReactNode;
}

const ROW_CONTROL_SELECTOR = [
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'label',
  'summary',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="menuitem"]',
  '[role="combobox"]',
  '[contenteditable="true"]',
].join(', ');

function isDomElement(target: EventTarget | null): target is Element {
  return (
    target !== null &&
    'nodeType' in target &&
    target.nodeType === 1 &&
    'closest' in target
  );
}

function isRowTarget(
  event: MouseEvent<HTMLTableRowElement> | KeyboardEvent<HTMLTableRowElement>,
): boolean {
  const { target, currentTarget } = event;
  if (!isDomElement(target) || !currentTarget.contains(target)) {
    return false;
  }
  const control = target.closest(ROW_CONTROL_SELECTOR);
  return control === null || !currentTarget.contains(control);
}

export function DataTableRow({
  onActivate,
  onMouseDown,
  activateOnSpace = false,
  selected = false,
  checked = false,
  focusable = false,
  dimmed = false,
  verticalAlign = 'middle',
  ref,
  children,
  ...attributes
}: DataTableRowProps): JSX.Element {
  const appearance = useContext(DataTableAppearanceContext);
  const interactive = onActivate !== undefined;
  let tabIndex: number | undefined;
  if (interactive) tabIndex = 0;
  else if (focusable) tabIndex = -1;
  let fillClassName = '';
  if (selected || checked)
    fillClassName = appearance !== 'card' ? '*:bg-muted' : 'bg-muted';
  else if (interactive) {
    fillClassName =
      appearance !== 'card' ? 'hover:*:bg-subtle' : 'hover:bg-subtle';
  }
  return (
    <tr
      {...attributes}
      ref={ref}
      aria-current={selected ? 'true' : undefined}
      data-checked={checked ? 'true' : undefined}
      tabIndex={tabIndex}
      onMouseDown={onMouseDown}
      onClick={
        onActivate === undefined
          ? undefined
          : (event): void => {
              const row = event.currentTarget;
              const selection = row.ownerDocument.getSelection();
              if (
                selection?.isCollapsed === false &&
                selection.containsNode(row, true)
              ) {
                return;
              }
              if (isRowTarget(event)) onActivate(event);
            }
      }
      onKeyDown={
        onActivate === undefined
          ? undefined
          : (event): void => {
              if (
                event.key !== 'Enter' &&
                !(activateOnSpace && event.key === ' ')
              ) {
                return;
              }
              if (event.target !== event.currentTarget) return;
              event.preventDefault();
              onActivate(event);
            }
      }
      className={joinClasses(
        appearance === 'compact' ? 'group h-8' : 'group h-9',
        appearance === 'card'
          ? 'border-t border-line-base'
          : 'data-table-plain-row *:first:rounded-l-row *:last:rounded-r-row',
        appearance !== 'card' &&
          interactive &&
          'data-table-plain-row-activatable',
        VERTICAL_ALIGN_CLASS[verticalAlign],
        interactive && 'focus-ring focus-ring-inset cursor-pointer',
        dimmed && 'opacity-55',
        fillClassName,
      )}
    >
      {children}
    </tr>
  );
}

export interface DataTableCellProps extends DataTableAttributes {
  readonly align?: DataTableAlign;
  readonly tone?: DataTableTone;
  readonly overflow?: DataTableOverflow;
  readonly showFrom?: DataTableBreakpoint;
  readonly colSpan?: number;
  readonly rowSpan?: number;
  readonly rowHeader?: boolean;
  readonly replay?: DataTableReplay;
  readonly children?: ReactNode;
}

export function DataTableCell({
  align = 'left',
  tone = 'secondary',
  overflow = 'nowrap',
  showFrom,
  colSpan,
  rowSpan,
  rowHeader = false,
  replay,
  children,
  ...attributes
}: DataTableCellProps): JSX.Element {
  const appearance = useContext(DataTableAppearanceContext);
  const className = joinClasses(
    'py-1 font-normal tabular-nums',
    CELL_INSET_CLASS[appearance],
    TEXT_ALIGN_CLASS[align],
    TONE_CLASS[tone],
    OVERFLOW_CLASS[overflow],
    useShowFromClass(showFrom),
    replay !== undefined && REPLAY_CLASS[replay],
  );
  const title =
    attributes.title ??
    (overflow === 'truncate' &&
    (typeof children === 'string' || typeof children === 'number')
      ? String(children)
      : undefined);
  if (rowHeader) {
    return (
      <th
        {...attributes}
        title={title}
        scope={rowSpan !== undefined && rowSpan > 1 ? undefined : 'row'}
        colSpan={colSpan}
        rowSpan={rowSpan}
        className={className}
      >
        {children}
      </th>
    );
  }
  return (
    <td
      {...attributes}
      title={title}
      colSpan={colSpan}
      rowSpan={rowSpan}
      className={className}
    >
      {children}
    </td>
  );
}

export function DataTableEmptyRow({
  colSpan,
  title,
  testId,
}: {
  readonly colSpan: number;
  readonly title: ReactNode;
  readonly testId?: string;
}): JSX.Element {
  return (
    <tr className="border-t border-line-base">
      <td colSpan={colSpan} className="px-3">
        <EmptyStateRow title={title} testId={testId} />
      </td>
    </tr>
  );
}

export interface DataTableSkeletonColumn {
  readonly align?: DataTableAlign;
  readonly showFrom?: DataTableBreakpoint;
  readonly header?: string;
}

const SKELETON_FIRST_COLUMN = [
  'Sample record',
  'Another sample record',
  'Sample',
] as const;

const SKELETON_NUMBERS = ['1,240', '86', '312'] as const;

function skeletonCellText(
  column: DataTableSkeletonColumn,
  columnIndex: number,
  rowIndex: number,
): string {
  if (columnIndex === 0) {
    return SKELETON_FIRST_COLUMN[rowIndex % SKELETON_FIRST_COLUMN.length] ?? '';
  }
  if (column.align === 'right') {
    return SKELETON_NUMBERS[rowIndex % SKELETON_NUMBERS.length] ?? '';
  }
  return column.header === undefined || column.header === ''
    ? 'Sample'
    : column.header;
}

export function DataTableSkeletonRows({
  columns,
  rows = 3,
  testId,
}: {
  readonly columns: ReadonlyArray<DataTableSkeletonColumn>;
  readonly rows?: number;
  readonly testId?: string;
}): JSX.Element {
  const rowIndexes = Array.from(
    { length: Math.max(1, Math.floor(rows)) },
    (_, index) => index,
  );
  return (
    <>
      {rowIndexes.map((rowIndex) => (
        <DataTableRow
          key={rowIndex}
          data-testid={rowIndex === 0 ? testId : undefined}
        >
          {columns.map((column, columnIndex) => (
            <DataTableCell
              key={columnIndex}
              align={column.align}
              tone={columnIndex === 0 ? 'primary' : 'secondary'}
              showFrom={column.showFrom}
            >
              {skeletonCellText(column, columnIndex, rowIndex)}
            </DataTableCell>
          ))}
        </DataTableRow>
      ))}
    </>
  );
}

export interface DataTableColumn<T> {
  readonly key: string;
  readonly header: string;
  readonly headerHidden?: boolean;
  readonly align?: DataTableAlign;
  readonly tone?: DataTableTone | ((row: T) => DataTableTone);
  readonly overflow?: DataTableOverflow;
  readonly width?: string;
  readonly minWidth?: string;
  readonly showFrom?: DataTableBreakpoint;
  readonly rowHeader?: boolean;
  readonly headerHint?: string;
  readonly tooltip?: string;
  readonly replay?: DataTableReplay;
  readonly render: (row: T, index: number) => ReactNode;
  readonly sortValue?: (row: T) => number | string | null;
  readonly firstSortDirection?: DataTableSortDirection;
}

export interface DataTableProps<T> {
  readonly columns: ReadonlyArray<DataTableColumn<T>>;
  readonly rows: readonly T[];
  readonly rowKey: (row: T, index: number) => string;
  readonly caption?: string;
  readonly emptyLabel?: ReactNode;
  readonly loading?: boolean;
  readonly loadingRows?: number;
  readonly columnGroups?: ReadonlyArray<DataTableColumnGroup>;
  readonly defaultSort?: DataTableSort;
  readonly sort?: DataTableSort | null;
  readonly onSortChange?: (sort: DataTableSort) => void;
  readonly onRowActivate?: (row: T) => void;
  readonly isRowInert?: (row: T) => boolean;
  readonly selectedRowKey?: string | null;
  readonly rowAttributes?: (row: T, index: number) => DataTableAttributes;
  readonly verticalAlign?: DataTableVerticalAlign;
  readonly layout?: 'auto' | 'fixed';
  readonly minWidth?: string;
  readonly breakpoints?: DataTableBreakpoints;
  readonly stickyHeader?: boolean;
  readonly testId?: string;
  readonly className?: string;
}

function compareSortValues(
  a: number | string | null,
  b: number | string | null,
  direction: number,
): number {
  if (a === null || b === null) {
    if (a === null && b === null) return 0;
    return a === null ? 1 : -1;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return (a - b) * direction;
  }
  return String(a).localeCompare(String(b)) * direction;
}

function derivedTestId(
  testId: string | undefined,
  suffix: string,
): string | undefined {
  return testId === undefined ? undefined : `${testId}-${suffix}`;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  caption,
  emptyLabel,
  loading = false,
  loadingRows,
  columnGroups,
  defaultSort,
  sort: controlledSort,
  onSortChange,
  onRowActivate,
  isRowInert,
  selectedRowKey,
  rowAttributes,
  verticalAlign,
  layout,
  minWidth,
  breakpoints,
  stickyHeader,
  testId,
  className,
}: DataTableProps<T>): JSX.Element {
  const [ownSort, setOwnSort] = useState<DataTableSort | null>(
    defaultSort ?? null,
  );
  const sortable =
    controlledSort !== undefined ||
    defaultSort !== undefined ||
    onSortChange !== undefined;
  const sort = controlledSort === undefined ? ownSort : controlledSort;

  const sortedRows = useMemo(() => {
    if (sort === null) return rows;
    const sortValue = columns.find(
      (column) => column.key === sort.key,
    )?.sortValue;
    if (sortValue === undefined) return rows;
    const direction = sort.direction === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) =>
      compareSortValues(sortValue(a), sortValue(b), direction),
    );
  }, [rows, columns, sort]);

  const toggleSort = (column: DataTableColumn<T>): void => {
    let next: DataTableSort;
    if (sort !== null && sort.key === column.key) {
      next = {
        key: column.key,
        direction: sort.direction === 'asc' ? 'desc' : 'asc',
      };
    } else {
      next = {
        key: column.key,
        direction:
          column.firstSortDirection ??
          (column.align === 'right' ? 'desc' : 'asc'),
      };
    }
    if (controlledSort === undefined) setOwnSort(next);
    onSortChange?.(next);
  };

  let body: ReactNode = null;
  if (loading) {
    body = <DataTableSkeletonRows columns={columns} rows={loadingRows} />;
  } else if (sortedRows.length === 0) {
    if (emptyLabel !== undefined) {
      body = (
        <DataTableEmptyRow
          colSpan={columns.length}
          title={emptyLabel}
          testId={derivedTestId(testId, 'empty')}
        />
      );
    }
  } else {
    body = sortedRows.map((row, index) => {
      const key = rowKey(row, index);
      const activate =
        onRowActivate === undefined || isRowInert?.(row) === true
          ? undefined
          : (): void => onRowActivate(row);
      return (
        <DataTableRow
          key={key}
          {...rowAttributes?.(row, index)}
          onActivate={activate}
          selected={selectedRowKey === key}
          verticalAlign={verticalAlign}
        >
          {columns.map((column, columnIndex) => (
            <DataTableCell
              key={column.key}
              align={column.align}
              tone={
                typeof column.tone === 'function'
                  ? column.tone(row)
                  : (column.tone ??
                    (columnIndex === 0 ? 'primary' : 'secondary'))
              }
              overflow={column.overflow}
              showFrom={column.showFrom}
              rowHeader={column.rowHeader}
              replay={column.replay}
            >
              {column.render(row, index)}
            </DataTableCell>
          ))}
        </DataTableRow>
      );
    });
  }

  const table = (
    <DataTableFrame
      caption={caption}
      layout={layout}
      minWidth={minWidth}
      breakpoints={breakpoints}
      busy={loading}
      testId={testId}
      className={loading ? undefined : className}
    >
      <DataTableHead groups={columnGroups} sticky={stickyHeader}>
        {columns.map((column) => (
          <DataTableHeaderCell
            key={column.key}
            align={column.align}
            width={column.width}
            minWidth={column.minWidth}
            showFrom={column.showFrom}
            labelHidden={column.headerHidden}
            tooltip={column.tooltip}
            hint={
              column.headerHint ? (
                <Tooltip label={column.headerHint} showOnPress>
                  <span
                    tabIndex={0}
                    aria-label={column.headerHint}
                    role="img"
                    data-testid={derivedTestId(testId, `hint-${column.key}`)}
                    className="focus-ring relative inline-flex rounded-sm fg-tertiary before:absolute before:-inset-0.5 before:content-[''] pointer-coarse:before:-inset-y-4"
                  >
                    <QuestionMarkIcon size="sm" />
                  </span>
                </Tooltip>
              ) : undefined
            }
            sort={
              sortable && column.sortValue !== undefined
                ? {
                    direction: sort?.key === column.key ? sort.direction : null,
                    onToggle: (): void => toggleSort(column),
                    testId: derivedTestId(testId, `sort-${column.key}`),
                  }
                : undefined
            }
          >
            {column.header}
          </DataTableHeaderCell>
        ))}
      </DataTableHead>
      <DataTableBody>{body}</DataTableBody>
    </DataTableFrame>
  );
  if (!loading) return table;
  return (
    <Skeleton
      loading
      label="Loading"
      testId={derivedTestId(testId, 'loading')}
      className={className}
    >
      {table}
    </Skeleton>
  );
}

export function CsvPreviewTable({
  header,
  rows,
}: {
  readonly header: readonly string[] | null;
  readonly rows: readonly (readonly string[])[];
}): JSX.Element {
  return (
    <table className="w-full border-separate border-spacing-0 text-xs">
      {header && (
        <thead className="sticky top-0 bg-base">
          <tr>
            {header.map((cell, index) => (
              <th
                key={index}
                className="border-b px-3 py-2 text-left font-semibold fg-primary"
              >
                {cell}
              </th>
            ))}
          </tr>
        </thead>
      )}
      <tbody>
        {rows.map((row, rowIndex) => (
          <tr key={rowIndex} className="hover:bg-secondary">
            {row.map((cell, index) => (
              <td
                key={index}
                className="border-b px-3 py-1.5 align-top fg-primary/90"
              >
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
