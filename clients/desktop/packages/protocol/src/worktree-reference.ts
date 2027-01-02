import { isWorktreeUuid } from './uuid';

export interface WorktreeReferenceRow {
  uuid: string;
  displayName: string;
}

export type WorktreeReferenceResult<R extends WorktreeReferenceRow> =
  | { kind: 'match'; row: R }
  | { kind: 'not-found'; candidates: string[] };

const MAX_CANDIDATES = 5;

export function worktreeIdOf(row: Pick<WorktreeReferenceRow, 'uuid'>): string {
  return row.uuid;
}

export function worktreeNameOf(
  row: Pick<WorktreeReferenceRow, 'displayName'>,
): string {
  return row.displayName;
}

export interface HostWorktreeRow {
  readonly uuid?: unknown;
  readonly displayName?: unknown;
  readonly id?: unknown;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function hostWorktreeRowId(row: HostWorktreeRow): string | undefined {
  return nonEmptyString(row.uuid) ?? nonEmptyString(row.id);
}

export function resolveWorktreeReference<R extends WorktreeReferenceRow>(
  rows: readonly R[],
  ref: string,
): WorktreeReferenceResult<R> {
  const wanted = ref.trim().toLowerCase();
  if (wanted.length > 0) {
    if (isWorktreeUuid(wanted)) {
      const byUuid = rows.find((row) => row.uuid === wanted);
      if (byUuid) return { kind: 'match', row: byUuid };
      const byName = rows.find(
        (row) => row.displayName.toLowerCase() === wanted,
      );
      if (byName) return { kind: 'match', row: byName };
    } else {
      const byName = rows.find(
        (row) => row.displayName.toLowerCase() === wanted,
      );
      if (byName) return { kind: 'match', row: byName };
    }
  }
  return {
    kind: 'not-found',
    candidates: rows
      .slice(0, MAX_CANDIDATES)
      .map((row) => `${row.displayName} (${row.uuid})`),
  };
}
