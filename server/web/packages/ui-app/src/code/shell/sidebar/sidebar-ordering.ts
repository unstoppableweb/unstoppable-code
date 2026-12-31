export type SidebarSortMode = 'last-updated' | 'manual';

export const DEFAULT_SIDEBAR_SORT_MODE: SidebarSortMode = 'manual';

export function resolveSidebarSortMode(
  mode: SidebarSortMode | undefined,
): SidebarSortMode {
  return mode === 'last-updated' ? 'last-updated' : DEFAULT_SIDEBAR_SORT_MODE;
}

export function toRecencyMs(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export interface OrderSidebarRowsOptions<T> {
  mode: SidebarSortMode | undefined;
  isPinned: (row: T) => boolean;
  recencyMs: (row: T) => number | undefined;
}

export function orderSidebarRows<T>(
  rows: readonly T[],
  options: OrderSidebarRowsOptions<T>,
): T[] {
  const pinned: T[] = [];
  const unpinned: T[] = [];
  for (const row of rows) {
    if (options.isPinned(row)) {
      pinned.push(row);
    } else {
      unpinned.push(row);
    }
  }

  return [...pinned, ...sortTail(unpinned, options)];
}

function sortTail<T>(rows: T[], options: OrderSidebarRowsOptions<T>): T[] {
  if (resolveSidebarSortMode(options.mode) === 'manual' || rows.length < 2) {
    return rows;
  }

  const timestamped: { row: T; recency: number }[] = [];
  for (const row of rows) {
    const recency = options.recencyMs(row);
    if (recency !== undefined) {
      timestamped.push({ row, recency });
    }
  }
  if (timestamped.length < 2) {
    return rows;
  }

  const sorted = timestamped
    .map((entry, index) => ({ ...entry, index }))
    .sort((left, right) =>
      right.recency === left.recency
        ? left.index - right.index
        : right.recency - left.recency,
    );

  let cursor = 0;
  return rows.map((row) =>
    options.recencyMs(row) === undefined ? row : (sorted[cursor++]?.row ?? row),
  );
}

export function canDragSidebarRow(
  mode: SidebarSortMode | undefined,
  pinned: boolean,
): boolean {
  return pinned || resolveSidebarSortMode(mode) === 'manual';
}

export interface SidebarWorkEntryOrderRow {
  pinned?: boolean;
  lastMessageAt?: string;
  lastTouchedAt?: string;
  createdAt?: string;
}

export function workEntryRecencyMs(
  entry: SidebarWorkEntryOrderRow,
): number | undefined {
  let latest: number | undefined;
  for (const timestamp of [
    entry.lastMessageAt,
    entry.lastTouchedAt,
    entry.createdAt,
  ]) {
    const recency = toRecencyMs(timestamp);
    if (recency !== undefined && (latest === undefined || recency > latest)) {
      latest = recency;
    }
  }
  return latest;
}

export function orderWorkEntryRows<T extends SidebarWorkEntryOrderRow>(
  entries: readonly T[],
  mode: SidebarSortMode | undefined,
): T[] {
  return orderSidebarRows(entries, {
    mode,
    isPinned: (entry) => entry.pinned === true,
    recencyMs: workEntryRecencyMs,
  });
}
