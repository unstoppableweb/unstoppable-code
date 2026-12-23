import { normalizeSidebarItemGroupName } from '@canopy/protocol/sidebar';
import {
  CoreSidebarGroupListResultSchema,
  type CoreSidebarGroupAssignParams,
  type CoreSidebarGroupListParams,
  type CoreSidebarGroupListResult,
  type SidebarGroupScope,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { CanopyOperationError } from '../../runtime/errors';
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
import {
  requireAppliedWorktreeInventory,
  sidebarGroupItemId,
  sidebarGroupPinnedIds,
  sidebarGroupRegistryItems,
  type SidebarGroupWorkEntryRow,
} from './registry-reconcile';
import {
  MAX_SIDEBAR_GROUPS_FILE_BYTES,
  readSidebarItemGroupsViews,
  sidebarGroupInventory,
  SidebarItemGroupsFileTooLargeError,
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
  /**
   * Non-latching read-only grouping preference projection for
   * `core.sidebar.group.list` (CAN-9905): returns the served value (primary,
   * else last-good, else default) without writing or latching recovery, or
   * `undefined` when unavailable.
   */
  readGroupChildBranchesWithBaseForList?: (
    signal?: AbortSignal,
  ) => Promise<boolean | undefined>;
  stackUnits: (rows: readonly R[], grouped: boolean) => string[][];
  readManifest(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<
    | { authority: 'ok'; document: Record<string, unknown> }
    | { authority: string }
  >;
  worktreeList: Pick<WorktreeListRepository<R>, 'read' | 'replace'>;
  /** Read-only Work Entry rows, for Cowork and Default Bot listings (CAN-9905). */
  readWorkEntries?: (
    workspaceId: string,
    signal?: AbortSignal,
  ) => Promise<readonly SidebarGroupWorkEntryRow[]>;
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
  list: (
    params: CoreSidebarGroupListParams,
    signal?: AbortSignal,
  ) => Promise<CoreSidebarGroupListResult>;
} {
  const unavailable = (): never =>
    refused('workspaceUnavailable', 'Sidebar group project is unavailable');

  function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
      throw new CanopyOperationError({
        kind: 'cancelled',
        message: 'Sidebar group list was cancelled.',
        retry: { kind: 'same_request' },
      });
    }
  }

  function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
  }

  function listUnavailable(message: string, cause?: unknown): never {
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        code: 'core.sidebar.workspaceUnavailable',
        message,
        retry: { kind: 'same_request' },
      },
      cause,
    );
  }

  async function readGroupsReadOnly(
    workspaceId: string,
    items: readonly (R | SidebarGroupWorkEntryRow)[],
    childIds: readonly string[],
    savedReferenceWorkspaceId?: string,
    signal?: AbortSignal,
  ): Promise<CoreSidebarGroupListResult> {
    throwIfAborted(signal);
    const inventory = sidebarGroupInventory(
      sidebarGroupRegistryItems(items),
      childIds,
      savedReferenceWorkspaceId,
    );
    let views;
    try {
      views = await readSidebarItemGroupsViews(workspaceId, inventory, {
        readOnly: true,
        maxBytes: MAX_SIDEBAR_GROUPS_FILE_BYTES,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw new CanopyOperationError(
          {
            kind: 'cancelled',
            message: 'Sidebar group list was cancelled.',
            retry: { kind: 'same_request' },
          },
          error,
        );
      }
      if (error instanceof SidebarItemGroupsFileTooLargeError) {
        // Terminal refusal: main's list path enforces the same sidecar cap so
        // oversized sidecars never bypass bounds onto synchronous main parsing.
        throw new CanopyOperationError(
          {
            kind: 'resource_exhausted',
            code: 'core.sidebar.workspaceUnavailable',
            message: error.message,
            details: { reason: 'fileTooLarge', maxBytes: error.maxBytes },
            retry: { kind: 'never' },
          },
          error,
        );
      }
      if (error instanceof SidebarItemGroupsVersionError) {
        throw new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.sidebar.unsupportedVersion',
            message: error.message,
            details: { version: error.version },
            retry: { kind: 'never' },
          },
          error,
        );
      }
      return listUnavailable('Sidebar group project is unavailable', error);
    }
    throwIfAborted(signal);
    const groups = options.orderGroups({
      groups: views.groups,
      order: items.map(sidebarGroupItemId),
      pinnedIds: sidebarGroupPinnedIds(items),
    });
    return CoreSidebarGroupListResultSchema.parse({ groups });
  }

  async function list(
    { scope }: CoreSidebarGroupListParams,
    signal?: AbortSignal,
  ): Promise<CoreSidebarGroupListResult> {
    throwIfAborted(signal);
    if ('appAdvisor' in scope) {
      if (!options.readWorkEntries)
        listUnavailable('Sidebar group project is unavailable');
      let entries: readonly SidebarGroupWorkEntryRow[];
      try {
        entries = await options.readWorkEntries(APP_ADVISOR_PROJECT_ID, signal);
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          throw new CanopyOperationError(
            {
              kind: 'cancelled',
              message: 'Sidebar group list was cancelled.',
              retry: { kind: 'same_request' },
            },
            error,
          );
        }
        return listUnavailable('Sidebar group project is unavailable', error);
      }
      return readGroupsReadOnly(
        APP_ADVISOR_PROJECT_ID,
        entries,
        [],
        undefined,
        signal,
      );
    }
    const { workspaceId } = scope;
    if (!options.isWritableScope(workspaceId)) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.sidebar.readOnlyScope',
        message: options.readOnlyScopeMessage,
        retry: { kind: 'never' },
      });
    }
    if (isBotProjectId(workspaceId))
      listUnavailable('Sidebar group project is unavailable');
    let manifest: Awaited<ReturnType<typeof options.readManifest>>;
    try {
      manifest = await options.readManifest(workspaceId, signal);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw new CanopyOperationError(
          {
            kind: 'cancelled',
            message: 'Sidebar group list was cancelled.',
            retry: { kind: 'same_request' },
          },
          error,
        );
      }
      throw error;
    }
    throwIfAborted(signal);
    if (manifest.authority !== 'ok' || !('document' in manifest))
      listUnavailable('Sidebar group project is unavailable');
    if (manifest.document.type === 'cowork') {
      if (!options.readWorkEntries)
        listUnavailable('Sidebar group project is unavailable');
      let entries: readonly SidebarGroupWorkEntryRow[];
      try {
        entries = await options.readWorkEntries(workspaceId, signal);
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          throw new CanopyOperationError(
            {
              kind: 'cancelled',
              message: 'Sidebar group list was cancelled.',
              retry: { kind: 'same_request' },
            },
            error,
          );
        }
        return listUnavailable('Sidebar group project is unavailable', error);
      }
      return readGroupsReadOnly(workspaceId, entries, [], undefined, signal);
    }
    const readGroupingPreference =
      options.readGroupChildBranchesWithBaseForList ??
      options.readGroupChildBranchesWithBase;
    let worktreesRead: WorktreeListRead<R>;
    let grouped: boolean | undefined;
    try {
      [worktreesRead, grouped] = await Promise.all([
        options.worktreeList.read(workspaceId, signal),
        readGroupingPreference(signal),
      ]);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw new CanopyOperationError(
          {
            kind: 'cancelled',
            message: 'Sidebar group list was cancelled.',
            retry: { kind: 'same_request' },
          },
          error,
        );
      }
      throw error;
    }
    throwIfAborted(signal);
    if (
      worktreesRead.authority === 'unreadable' ||
      (worktreesRead.authority === 'ok' && !worktreesRead.complete)
    ) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.sidebar.workspaceUnavailable',
        message: 'Worktree registry is unavailable',
        details: { reason: 'worktreesUnavailable' },
        retry: { kind: 'same_request' },
      });
    }
    if (grouped === undefined) {
      // Plain unavailable (without `core.sidebar.workspaceUnavailable`) lets
      // Electron main fall back to its read-only preference projection when
      // daemon preferences recovery cannot supply a value.
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'Grouping preference is unavailable',
        retry: { kind: 'same_request' },
      });
    }
    const worktrees =
      worktreesRead.authority === 'ok' ? worktreesRead.worktrees : [];
    const units = options.stackUnits(worktrees, grouped);
    return readGroupsReadOnly(
      workspaceId,
      worktrees,
      units.flatMap((unit) => unit.slice(1)),
      workspaceId,
      signal,
    );
  }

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
    list,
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
