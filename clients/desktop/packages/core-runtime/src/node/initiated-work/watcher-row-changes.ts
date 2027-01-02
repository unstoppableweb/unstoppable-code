import { isDeepStrictEqual } from 'node:util';
import type {
  CanopyJsonValue,
  WatcherStoreCommitParams,
  WatcherStoreRowChanges,
} from '@canopy/protocol/canopy-core';
import { isRecord } from './watcher-store-codec';

const REMEMBERED_CHANGES = 256;

export interface WatcherRowChange {
  readonly from: string;
  readonly to: string;
  readonly id: string;
  readonly before: Record<string, unknown>;
  readonly after: Record<string, unknown>;
}

function checkState(row: Record<string, unknown>): {
  readonly state: Record<string, unknown>;
  readonly cancellation: unknown;
} {
  const state = isRecord(row.runtimeState) ? { ...row.runtimeState } : {};
  const cancellation = state.cancellationPending;
  delete state.cancellationPending;
  return { state, cancellation };
}

function withChange(
  row: Record<string, unknown>,
  change: WatcherRowChange,
): Record<string, unknown> | null {
  const { state, cancellation } = checkState(row);
  if (!isDeepStrictEqual(state, checkState(change.before).state)) return null;
  return {
    ...row,
    ...(row.status === change.before.status && {
      status: change.after.status,
    }),
    updatedAt: change.after.updatedAt,
    runtimeState: {
      ...checkState(change.after).state,
      ...(cancellation !== undefined && { cancellationPending: cancellation }),
    },
  };
}

export function isWatcherRow(
  row: unknown,
  id: string,
): row is Record<string, unknown> {
  return isRecord(row) && row.kind === undefined && row.id === id;
}

export function toWatcherRowChanges(
  rows: readonly CanopyJsonValue[],
  stored: readonly CanopyJsonValue[],
): WatcherStoreRowChanges {
  const indexes = new Map(stored.map((row, index) => [row, index]));
  const changes: WatcherStoreRowChanges = [];
  let kept: { keepFrom: number; count: number } | undefined;
  for (const row of rows) {
    const index =
      typeof row === 'object' && row !== null ? indexes.get(row) : undefined;
    if (index === undefined) {
      kept = undefined;
      changes.push({ row });
      continue;
    }
    indexes.delete(row);
    if (kept && index === kept.keepFrom + kept.count) {
      kept.count += 1;
    } else {
      kept = { keepFrom: index, count: 1 };
      changes.push(kept);
    }
  }
  return changes;
}

export interface WatcherStoreRows {
  readonly canonical?: readonly CanopyJsonValue[];
  readonly legacy?: readonly CanopyJsonValue[];
}

export function withWatcherRowChanges(
  params: WatcherStoreCommitParams,
  stored: WatcherStoreRows,
): WatcherStoreCommitParams {
  const { canonicalRows, legacy, ...rest } = params;
  if (rest.promotedCanonicalRows) return params;
  return {
    ...rest,
    ...(canonicalRows &&
      (stored.canonical
        ? {
            canonicalRowChanges: toWatcherRowChanges(
              canonicalRows,
              stored.canonical,
            ),
          }
        : { canonicalRows })),
    ...(legacy &&
      (stored.legacy
        ? {
            legacyRowChanges: {
              updatedAt: legacy.updatedAt,
              rows: toWatcherRowChanges(legacy.watchers, stored.legacy),
            },
          }
        : { legacy })),
  };
}

export function applyWatcherRowChanges<Row>(
  changes: WatcherStoreRowChanges,
  stored: readonly Row[],
): (Row | CanopyJsonValue)[] | null {
  const ranges = changes
    .flatMap((change) => ('row' in change ? [] : [change]))
    .sort((a, b) => a.keepFrom - b.keepFrom);
  let end = 0;
  for (const { keepFrom, count } of ranges) {
    if (keepFrom < end) return null;
    end = keepFrom + count;
  }
  if (end > stored.length) return null;
  return changes.flatMap<Row | CanopyJsonValue>((change) =>
    'row' in change
      ? [change.row]
      : stored.slice(change.keepFrom, change.keepFrom + change.count),
  );
}

export class WatcherRowChanges {
  private changes: WatcherRowChange[] = [];

  add(change: WatcherRowChange): void {
    this.changes = [...this.changes, change].slice(-REMEMBERED_CHANGES);
  }

  private since(
    expected: string | null | undefined,
    current: string | null,
  ): ReadonlySet<WatcherRowChange> | null {
    const unseen = new Set<WatcherRowChange>();
    let revision = expected;
    while (revision !== current) {
      const next = this.changes.find(
        (change) => change.from === revision && !unseen.has(change),
      );
      if (!next) return null;
      unseen.add(next);
      revision = next.to;
    }
    return unseen;
  }

  rowsAt(
    expected: string | null | undefined,
    current: string | null,
    rows: readonly unknown[],
  ): readonly unknown[] | null {
    const unseen = this.since(expected, current);
    if (!unseen) return null;
    const earlier = [...rows];
    for (const { id, before } of Array.from(unseen).reverse()) {
      const index = earlier.findIndex((row) => isWatcherRow(row, id));
      if (index < 0) return null;
      earlier[index] = before;
    }
    return earlier;
  }

  onto<Row>(
    rows: readonly Row[],
    expected: string | null | undefined,
    current: string | null,
  ): readonly (Row | Record<string, unknown>)[] | null {
    const unseen = this.since(expected, current);
    if (!unseen) return null;
    const kept: (Row | Record<string, unknown>)[] = [...rows];
    for (const change of this.changes) {
      const index = kept.findIndex((row) => isWatcherRow(row, change.id));
      const row = index < 0 ? undefined : kept[index];
      if (!isWatcherRow(row, change.id)) continue;
      const changed = withChange(row, change);
      if (changed) kept[index] = changed;
      else if (unseen.has(change)) return null;
    }
    return kept;
  }
}
