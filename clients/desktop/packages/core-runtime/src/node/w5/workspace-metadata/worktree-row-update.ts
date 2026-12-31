import { W5CommitRefusedError } from '../commit-log/errors';
import type { W5CommitLogFileStore } from '../commit-log-file-store';
import type { W5CommitOptions } from '../commit-scope';
import {
  WorktreeRegistryUnreadableError,
  type W5WorktreeListReadRow,
  type WorktreeListRepository,
} from '../worktree-list-repository';

export type W5WorktreeLifecycleRow = W5WorktreeListReadRow & {
  setupPhase?: unknown;
  creation?: unknown;
};

export const W5_WORKTREE_LIFECYCLE_ROW_FIELDS: ReadonlySet<string> = new Set([
  'setupPhase',
  'creation',
]);

export interface W5WorktreeRowUpdate {
  update(
    workspaceId: string,
    worktreeId: string,
    operation: string,
    apply: (row: W5WorktreeLifecycleRow) => W5WorktreeLifecycleRow | null,
  ): Promise<{ found: boolean; row: W5WorktreeLifecycleRow | null }>;
  read(
    workspaceId: string,
    worktreeId: string,
    options?: { readonly complete?: boolean },
  ): Promise<W5WorktreeLifecycleRow | undefined>;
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

export interface ListDecision<R> {
  readonly rows: W5WorktreeLifecycleRow[] | null;
  readonly result: R;
}

type ListRead = Awaited<
  ReturnType<WorktreeListRepository<W5WorktreeLifecycleRow>['read']>
>;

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
  readonly admit: <T>(run: () => Promise<T>) => Promise<T>;
  readonly list: Pick<
    WorktreeListRepository<W5WorktreeLifecycleRow>,
    'read' | 'replace'
  >;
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
