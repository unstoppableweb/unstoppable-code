import { isWorktreeUuid } from './uuid';

/**
 * Resolving what a person, agent or remote caller wrote for a worktree: its
 * name or its UUID. Every inbound boundary resolves first and then uses the
 * row's ID; `core.*` operations take the ID only. See
 * docs/planning/2026-10-25-worktree-uuid-identity/design.md.
 */

export interface WorktreeReferenceRow {
  uuid: string;
  displayName: string;
}

export type WorktreeReferenceResult<R extends WorktreeReferenceRow> =
  | { kind: 'match'; row: R }
  /** Up to five active worktrees, as `displayName (uuid)`. */
  | { kind: 'not-found'; candidates: string[] };

const MAX_CANDIDATES = 5;

/** The ID a resolved row is addressed by. */
export function worktreeIdOf(row: Pick<WorktreeReferenceRow, 'uuid'>): string {
  return row.uuid;
}

/** The name shown for a row. */
export function worktreeNameOf(
  row: Pick<WorktreeReferenceRow, 'displayName'>,
): string {
  return row.displayName;
}

/**
 * A worktree row as a desktop host lists it (`projects:load`). From remote
 * protocol 29 it carries `uuid` and `displayName`; an older host sends only
 * `id`, the worktree's name, which is also the ID it addresses it by.
 */
export interface HostWorktreeRow {
  readonly uuid?: unknown;
  readonly displayName?: unknown;
  readonly id?: unknown;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A host row's worktree ID: `uuid`, else an older host's `id`. */
export function hostWorktreeRowId(row: HostWorktreeRow): string | undefined {
  return nonEmptyString(row.uuid) ?? nonEmptyString(row.id);
}

/** A host row's worktree name: `displayName`, else an older host's `id`. */
export function hostWorktreeRowName(row: HostWorktreeRow): string | undefined {
  return nonEmptyString(row.displayName) ?? nonEmptyString(row.id);
}

/**
 * Matches `ref` against the given active rows. A UUID-shaped reference
 * matches `uuid` first and then a row whose name equals it (older CLI
 * worktrees can have UUID-shaped names); anything else matches the name.
 * Both comparisons ignore surrounding whitespace and case.
 */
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
