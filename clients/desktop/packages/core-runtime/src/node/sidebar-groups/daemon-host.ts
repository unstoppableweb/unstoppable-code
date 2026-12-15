import { normalizeSidebarItemGroupName } from '@canopy/protocol/sidebar';
import type {
  CoreSidebarGroupAssignParams,
  SidebarGroupScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { W5CommitRefusedError } from '../w5/commit-log/errors';
import type { W5CommitLogFileStore } from '../w5/commit-log-file-store';
import { withW5RepositoryLock } from '../w5/repository-locks';
import type {
  W5WorktreeListRow,
  WorktreeListRead,
  WorktreeListRepository,
} from '../w5/worktree-list-repository';
import { reorderWorktreesById } from '../worktree/update-policy';
import {
  SidebarGroupRefusedError,
  type SidebarGroupLifecycleHost,
  type SidebarGroupRefusal,
} from './lifecycle';
import {
  createSidebarGroupTransaction,
  decideSidebarGroupWorktrees,
  INVALID_SIDEBAR_GROUP_MOVE_ANCHOR,
  SIDEBAR_GROUP_DECISIONS,
  SidebarItemGroupRefusalError,
  type SidebarGroupRegistryState,
} from './operations';
import { requireAppliedWorktreeInventory } from './registry-reconcile';
import {
  SidebarItemGroupsVersionError,
  withSidebarItemGroupsLock,
} from './sidecar-store';
import type { W5WorktreeSidebarGroupHost } from './w5-worktree-reconcile';

/*
 * core-daemon's host for the six `core.sidebar.group` writes (CAN-9912
 * B-3): a code project's group file and worktree order, decided by the same
 * moved decisions as Electron main's service. The worktree list lock is
 * held from the read to the list write, and the group file is written
 * first, under its own lock, as main does (worktree-update.ts). Main sends
 * local code-project writes. A Cowork, App Advisor or
 * Bot scope is refused here as unavailable, and main keeps those in process.
 */

type Row = W5WorktreeListRow & {
  pinned?: boolean;
  hidden?: boolean;
  branchGroupingOverride?: unknown;
};

export interface W5SidebarGroupLifecycleHostOptions<R extends Row> extends Pick<
  W5WorktreeSidebarGroupHost,
  'readGroupChildBranchesWithBase' | 'orderGroups'
> {
  stackUnits: (rows: readonly R[], grouped: boolean) => string[][];
  readManifest(
    workspaceId: string,
  ): Promise<
    | { authority: 'ok'; document: Record<string, unknown> }
    | { authority: string }
  >;
  worktreeList: Pick<WorktreeListRepository<R>, 'read' | 'replace'>;
  /** The worktree list's lock path. */
  listPath(workspaceId: string): string;
  store: W5CommitLogFileStore;
  isWritableScope(workspaceId: string): boolean;
  readOnlyScopeMessage: string;
}

const REFUSAL_CODES: Record<string, SidebarGroupRefusal> = {
  group_limit_reached: 'groupLimitReached',
  item_not_groupable: 'itemNotGroupable',
  group_not_found: 'groupNotFound',
};

function refused(refusal: SidebarGroupRefusal, message: string): never {
  throw new SidebarGroupRefusedError(refusal, new Error(message));
}

/** The refusals raised before either file is installed, typed as main's adapter types them. */
function typed(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof SidebarGroupRefusedError)
    return error;
  const refusal =
    error instanceof SidebarItemGroupRefusalError
      ? REFUSAL_CODES[error.code]
      : error instanceof SidebarItemGroupsVersionError
        ? 'unsupportedVersion'
        : error.message === INVALID_SIDEBAR_GROUP_MOVE_ANCHOR
          ? 'invalidAnchor'
          : undefined;
  return refusal ? new SidebarGroupRefusedError(refusal, error) : error;
}

export function createW5SidebarGroupLifecycleHost<R extends Row>(
  options: W5SidebarGroupLifecycleHostOptions<R>,
): SidebarGroupLifecycleHost & {
  assign: (params: CoreSidebarGroupAssignParams) => Promise<unknown>;
} {
  const unavailable = (): never =>
    refused('workspaceUnavailable', 'Sidebar group project is unavailable');

  async function write<T>(
    scope: SidebarGroupScope,
    operation: (state: SidebarGroupRegistryState<R>) => T,
  ): Promise<T> {
    if (!('workspaceId' in scope)) return unavailable();
    const { workspaceId } = scope;
    if (!options.isWritableScope(workspaceId))
      refused('readOnlyScope', options.readOnlyScopeMessage);
    if (isBotProjectId(workspaceId)) return unavailable();
    const manifest = await options.readManifest(workspaceId);
    if (!('document' in manifest) || manifest.document.type === 'cowork')
      return unavailable();
    const transaction = createSidebarGroupTransaction(
      {
        workspaceId,
        workEntries: false,
        sortMode:
          manifest.document.itemSortMode === 'last-updated'
            ? 'last-updated'
            : 'manual',
      },
      operation,
      {
        orderGroups: options.orderGroups,
        assertPaired: () => {},
        paired: false,
      },
    );
    try {
      await withW5RepositoryLock(
        { kind: 'list', path: options.listPath(workspaceId) },
        () =>
          withSidebarItemGroupsLock(workspaceId, async () => {
            const previous: WorktreeListRead<R> =
              await options.worktreeList.read(workspaceId);
            if (previous.authority !== 'ok' || !previous.complete)
              return unavailable();
            try {
              await requireAppliedWorktreeInventory(options.store, workspaceId);
            } catch (error) {
              if (
                error instanceof W5CommitRefusedError &&
                error.reason === 'unapplied-change'
              )
                refused('unappliedChange', error.message);
              throw error;
            }
            const grouped = await options.readGroupChildBranchesWithBase();
            if (grouped === undefined) return unavailable();
            const rows = previous.worktrees;
            const { order, commitMembership, ungroupItemIds } =
              await decideSidebarGroupWorktrees(
                transaction,
                rows,
                grouped,
                options.stackUnits,
                { locked: true },
              );
            const rowIds = new Set(rows.map((row) => row.uuid));
            if (
              order.length !== rows.length ||
              new Set(order).size !== rows.length ||
              order.some((id) => !rowIds.has(id))
            )
              throw new Error('Sidebar order contains an unknown item');
            // No list change reaches storage if the group file can't be written.
            await commitMembership();
            const ungrouped = new Set(ungroupItemIds);
            await options.worktreeList.replace(
              workspaceId,
              reorderWorktreesById(rows, order).map((row) =>
                ungrouped.has(row.uuid)
                  ? { ...row, branchGroupingOverride: 'ungroup' as const }
                  : row,
              ),
              previous,
            );
          }),
      );
    } catch (error) {
      throw typed(error);
    }
    return transaction.result();
  }

  return {
    assign: ({ scope, ...request }) => {
      const name = normalizeSidebarItemGroupName(request.name);
      if (!name)
        refused('groupNameRequired', 'Sidebar item group name is required');
      return write(scope, (state) =>
        SIDEBAR_GROUP_DECISIONS.assign(state, { ...request, name }),
      );
    },
    create: ({ scope, ...request }) =>
      write(scope, (state) => SIDEBAR_GROUP_DECISIONS.create(state, request)),
    update: ({ scope, ...request }) =>
      write(scope, (state) => SIDEBAR_GROUP_DECISIONS.update(state, request)),
    ungroup: ({ scope, ...request }) =>
      write(scope, (state) => SIDEBAR_GROUP_DECISIONS.ungroup(state, request)),
    moveItem: ({ scope, ...request }) =>
      write(scope, (state) => SIDEBAR_GROUP_DECISIONS.moveItem(state, request)),
    moveGroup: ({ scope, ...request }) =>
      write(scope, (state) =>
        SIDEBAR_GROUP_DECISIONS.moveGroup(state, request),
      ),
  };
}
