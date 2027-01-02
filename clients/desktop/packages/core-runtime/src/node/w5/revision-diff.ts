import { isDeepStrictEqual } from 'node:util';
import { isJsonObject } from './file-store';

export function equalW5Contents(
  previousRaw: string | null,
  nextRaw: string,
): boolean {
  return (
    previousRaw !== null &&
    isDeepStrictEqual(JSON.parse(previousRaw), JSON.parse(nextRaw))
  );
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

function rowContent(
  row: Record<string, unknown>,
  excludeOrder: boolean,
): object {
  return excludeOrder
    ? Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'order'))
    : row;
}

export function diffW5Rows(
  previous: unknown,
  next: unknown,
  index: boolean,
  keyOf: (row: Record<string, unknown>) => unknown = (row) => row.id,
): {
  collectionChanged: boolean;
  changedIds: string[];
} {
  const before = rows(previous);
  const after = rows(next);
  const membership = (entries: Record<string, unknown>[]): unknown[] =>
    entries.map((entry) =>
      index ? [keyOf(entry), entry.order] : keyOf(entry),
    );
  const byId = (entries: Record<string, unknown>[]): Map<string, object> =>
    new Map(
      entries.flatMap((entry) => {
        const key = keyOf(entry);
        return typeof key === 'string'
          ? [[key, rowContent(entry, index)] as const]
          : [];
      }),
    );
  const oldRows = byId(before);
  const newRows = byId(after);
  return {
    collectionChanged: !isDeepStrictEqual(
      membership(before),
      membership(after),
    ),
    changedIds: Array.from(
      new Set([...Array.from(oldRows.keys()), ...Array.from(newRows.keys())]),
    ).filter((id) => !isDeepStrictEqual(oldRows.get(id), newRows.get(id))),
  };
}
