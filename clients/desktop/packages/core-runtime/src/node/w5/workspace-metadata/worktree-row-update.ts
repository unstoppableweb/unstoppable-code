import { W5CommitRefusedError } from '../commit-log/errors';
import type { W5CommitLogFileStore } from '../commit-log-file-store';
import type { W5CommitOptions } from '../commit-scope';
import {
  WorktreeRegistryUnreadableError,
  type W5WorktreeListReadRow,
  type WorktreeListRepository,
} from '../worktree-list-repository';

/*
 * One worktree row, decided and written under its list's W5 lock (CAN-10303):
 * the daemon's writer for the lifecycle decisions a wire call makes after its
 * Git work, as the desktop's `updateWorkspaceWorktree` is for its own. Each
 * call is one unkeyed commit; it adds no writer beside the daemon's W5
 * authority.
 */

/** A list row with the lifecycle fields these decisions write. */
export type W5WorktreeLifecycleRow = W5WorktreeListReadRow & {
  setupPhase?: unknown;
  creation?: unknown;
};

/** The row fields a lifecycle decision may clear. */
export const W5_WORKTREE_LIFECYCLE_ROW_FIELDS: ReadonlySet<string> = new Set([
  'setupPhase',
  'creation',
]);

export interface W5WorktreeRowUpdate {
  /**
   * Applies `apply` to the row at `worktreeId` and writes what it answers;
   * `null`, or the row itself, writes nothing. No list is no row. A list it
   * cannot read, or one missing rows it cannot read when the row is not
   * among those it can, is refused: no answer would be trustworthy.
   */
  update(
    workspaceId: string,
    worktreeId: string,
    operation: string,
    apply: (row: W5WorktreeLifecycleRow) => W5WorktreeLifecycleRow | null,
  ): Promise<{ found: boolean; row: W5WorktreeLifecycleRow | null }>;
  /**
   * The row at `worktreeId` as stored now, without the list's lock;
   * `undefined` when the list has none. Refused as `update` refuses, and,
   * with `complete`, when the list left out rows it could not read.
   */
  read(
    workspaceId: string,
    worktreeId: string,
    options?: { readonly complete?: boolean },
  ): Promise<W5WorktreeLifecycleRow | undefined>;
  /**
   * CAN-10304: applies `apply` to the whole list and writes the rows it
   * answers, in one commit under the list's lock; `rows: null` writes
   * nothing. An absent list reads as empty. A list it cannot read, or one
   * missing rows it cannot read, is refused: a create can't prove a name or
   * path free. `beforeWrite` runs just before the write. `expectedRevisions`
   * is checked by the same commit, under the list's lock (CAN-10304).
   */
  updateList<R>(
    workspaceId: string,
    operation: string,
    apply: (
      worktrees: readonly W5WorktreeLifecycleRow[],
    ) => Promise<ListDecision<R>> | ListDecision<R>,
    options?: {
      readonly beforeWrite?: () => void;
      readonly expectedRevisions?: W5CommitOptions['expectedRevisions'];
    },
  ): Promise<R>;
}

/** A whole-list decision: the rows to write (`null` writes nothing) and its answer. */
export interface ListDecision<R> {
  readonly rows: W5WorktreeLifecycleRow[] | null;
  readonly result: R;
}

type ListRead = Awaited<
  ReturnType<WorktreeListRepository<W5WorktreeLifecycleRow>['read']>
>;

/**
 * The row at `worktreeId`, `undefined` when the list (or an absent one) has
 * none, or a refusal when the answer can't be trusted.
 */
function rowOf(
  list: ListRead,
  workspaceId: string,
  worktreeId: string,
  complete = false,
): W5WorktreeLifecycleRow | undefined {
  if (list.authority === 'absent') return undefined;
  if (list.authority !== 'ok')
    throw new W5CommitRefusedError(
      'recovery-required',
      `Worktree list for ${workspaceId} could not be read.`,
    );
  const row = list.worktrees.find((entry) => entry.uuid === worktreeId);
  if ((complete || row === undefined) && !list.complete)
    throw new W5CommitRefusedError(
      'recovery-required',
      `Worktree list for ${workspaceId} has rows that could not be read.`,
    );
  return row;
}

/**
 * Every row of the list, or the desktop's own refusal (U2) when the list
 * can't prove absence, so both hosts answer an unreadable list alike.
 */
function wholeListOf(list: ListRead): readonly W5WorktreeLifecycleRow[] {
  if (list.authority === 'absent') return [];
  if (list.authority !== 'ok' || !list.complete)
    throw new WorktreeRegistryUnreadableError(
      list.authority === 'unreadable' ? list.error : undefined,
    );
  return list.worktrees;
}

export function createW5WorktreeRowUpdate(deps: {
  readonly store: Pick<W5CommitLogFileStore, 'withCommit'>;
  /** Admits the call to the list's storage. */
  readonly admit: <T>(run: () => Promise<T>) => Promise<T>;
  readonly list: Pick<
    WorktreeListRepository<W5WorktreeLifecycleRow>,
    'read' | 'replace'
  >;
  /** The list file's lock path. */
  readonly lockPath: (workspaceId: string) => string;
}): W5WorktreeRowUpdate {
  return {
    update: (workspaceId, worktreeId, operation, apply) =>
      deps.admit(() =>
        deps.store.withCommit(
          {
            operation,
            locks: [{ kind: 'list', path: deps.lockPath(workspaceId) }],
          },
          async () => {
            const previous = await deps.list.read(workspaceId);
            const current = rowOf(previous, workspaceId, worktreeId);
            if (current === undefined || previous.authority !== 'ok')
              return { found: false, row: null };
            const next = apply(current);
            if (next !== null && next !== current)
              await deps.list.replace(
                workspaceId,
                previous.worktrees.map((row) => (row === current ? next : row)),
                previous,
              );
            return { found: true, row: next };
          },
        ),
      ),
    read: (workspaceId, worktreeId, options) =>
      deps.admit(async () =>
        rowOf(
          await deps.list.read(workspaceId),
          workspaceId,
          worktreeId,
          options?.complete === true,
        ),
      ),
    updateList: (workspaceId, operation, apply, options) =>
      deps.admit(() =>
        deps.store.withCommit(
          {
            operation,
            locks: [{ kind: 'list', path: deps.lockPath(workspaceId) }],
            ...(options?.expectedRevisions === undefined
              ? {}
              : { expectedRevisions: options.expectedRevisions }),
          },
          async () => {
            const previous = await deps.list.read(workspaceId);
            const { rows, result } = await apply(wholeListOf(previous));
            if (rows !== null) {
              options?.beforeWrite?.();
              await deps.list.replace(workspaceId, rows, previous);
            }
            return result;
          },
        ),
      ),
  };
}
