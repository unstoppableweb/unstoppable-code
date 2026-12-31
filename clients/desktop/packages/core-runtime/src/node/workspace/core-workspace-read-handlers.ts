import type {
  CanopyQueryHandlerMap,
  CanopyQueryParams,
  CanopyQueryResult,
  CoreWorkspace,
  CoreWorktree,
} from '@canopy/protocol/canopy-core';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { W5CaptureRequest } from '../w5/commit-log/capture-contract';
import {
  createW5DaemonReadModel,
  type W5DaemonReadModelOptions,
  type W5DaemonReadView,
} from '../w5/daemon-read-model';
import {
  checkCoreWorkspaceGetParams,
  checkCoreWorkspaceListParams,
  checkCoreWorktreeGetParams,
  checkCoreWorktreeListParams,
  differentListing,
  listBinding,
  listPage,
  projectCoreWorkspaceGet,
  projectCoreWorkspaceList,
  projectCoreWorktreeGet,
  projectCoreWorktreeList,
  publishCoreWorkspaceItem,
  publishCoreWorkspaceList,
  unservedCoreWorkspaceRevision,
  type CoreWorkspaceListPage,
  type CoreWorkspaceProjected,
  type CoreWorkspaceProjectedList,
  type CoreWorkspaceProjectedRow,
  type CoreWorkspaceProjectionReads,
  type CoreWorkspaceRevisions,
} from './core-workspace-projection';
import {
  projectReadProvenance,
  publishableRevisions,
} from './core-workspace-read-provenance';
import {
  createCoreReadSnapshotStore,
  type CoreReadSnapshotBinding,
  type CoreReadSnapshotOperation,
  type CoreReadSnapshotStore,
} from './core-workspace-read-snapshots';
import { createW5CoreWorkspaceProjectionReads } from './core-workspace-w5-reads';
import type { WorkspaceCheckoutReads } from './workspace-checkout-reads';
import type { WorkspaceConfigNormalizer } from './workspace-config-normalizer';

/*
 * The daemon's `core.workspace.*` / `core.worktree.*` list and get
 * (CAN-8350): the shared projection (CAN-7239) over one view of the daemon's
 * W5 read model per query, with desktop's checks, request shapes, provenance,
 * paging and errors. Results are path-free by construction; a capture failure
 * fails the query with its own error, as desktop's adapter rethrows it.
 */

export type CoreWorkspaceReadHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  | 'core.workspace.list'
  | 'core.workspace.get'
  | 'core.worktree.list'
  | 'core.worktree.get'
>;

type PinnedList<Operation extends CoreReadSnapshotOperation, Item> = {
  readonly operation: Operation;
  readonly items: Item[];
  readonly collectionRevision?: number;
};

type Pinned =
  | PinnedList<'core.workspace.list', CoreWorkspace>
  | PinnedList<'core.worktree.list', CoreWorktree>;

export interface CoreWorkspaceReadsOptions extends W5DaemonReadModelOptions {
  /** The daemon's own authority; a scope naming another is refused. */
  readonly authorityId: string;
  /** The manifest normalizer Electron main reads with (CAN-8809). */
  readonly normalizer: WorkspaceConfigNormalizer;
  /** The checkout reads a listing and the source overlay need (CAN-8809). */
  readonly checkout?: WorkspaceCheckoutReads;
}

export interface CoreWorkspaceReads {
  readonly handlers: CoreWorkspaceReadHandlers;
  /** Teardown: drops every listing and stops the read model. */
  stop(): void;
}

const DISCOVER_WORKSPACES: W5CaptureRequest = {
  files: [],
  discoverWorkspaces: true,
};

/** The index and one workspace's `files`, as desktop requests them. */
function workspaceCapture(
  workspaceId: string,
  files: readonly ('manifest' | 'worktrees')[],
): W5CaptureRequest {
  return {
    discoverWorkspaces: false,
    files: [{ kind: 'index' }, ...files.map((kind) => ({ kind, workspaceId }))],
  };
}

function revisionsOf(
  view: W5DaemonReadView,
  projected: CoreWorkspaceProjected<unknown>,
): CoreWorkspaceRevisions {
  return publishableRevisions(
    projectReadProvenance(view, projected.filters, projected.resources),
  );
}

export function createCoreWorkspaceReads(
  options: CoreWorkspaceReadsOptions,
): CoreWorkspaceReads {
  const { authorityId } = options;
  const model = createW5DaemonReadModel(options);
  const snapshots: CoreReadSnapshotStore<Pinned> =
    createCoreReadSnapshotStore<Pinned>();

  const reads = (view: W5DaemonReadView): CoreWorkspaceProjectionReads =>
    createW5CoreWorkspaceProjectionReads(view.readers, view, {
      normalizer: options.normalizer,
      checkout: options.checkout,
    });

  /** One projected item, read and published from one view. */
  const item = <Item extends object>(
    request: W5CaptureRequest,
    context: CanopyHandlerContext,
    project: (
      reads: CoreWorkspaceProjectionReads,
    ) => Promise<CoreWorkspaceProjected<CoreWorkspaceProjectedRow<Item>>>,
  ): Promise<Item> =>
    model.read(request, context.signal, async (view) => {
      const projected = await project(reads(view));
      return publishCoreWorkspaceItem(
        projected.result,
        revisionsOf(view, projected),
      );
    });

  /** A listing's first page, pinning the rest when it spans pages. */
  const firstPage = <Item extends object>(
    binding: CoreReadSnapshotBinding,
    request: W5CaptureRequest,
    context: CanopyHandlerContext,
    project: (
      reads: CoreWorkspaceProjectionReads,
    ) => Promise<CoreWorkspaceProjected<CoreWorkspaceProjectedList<Item>>>,
    pin: (published: {
      items: Item[];
      collectionRevision?: number;
    }) => Pinned & { readonly items: Item[] },
  ): Promise<CoreWorkspaceListPage<Item>> =>
    model.read(request, context.signal, async (view) => {
      const projected = await project(reads(view));
      const pinned = pin(
        publishCoreWorkspaceList(
          projected.result,
          revisionsOf(view, projected),
        ),
      );
      return listPage(
        pinned,
        0,
        binding.pageSize,
        snapshots.open(binding, pinned, pinned.items.length),
      );
    });

  const handlers: CoreWorkspaceReadHandlers = {
    'core.workspace.list': async (
      params: CanopyQueryParams<'core.workspace.list'>,
      context: CanopyHandlerContext,
    ): Promise<CanopyQueryResult<'core.workspace.list'>> => {
      checkCoreWorkspaceListParams(params, authorityId);
      const binding = listBinding(
        'core.workspace.list',
        params,
        context.caller,
      );
      if (params.cursor !== undefined) {
        const page = snapshots.resume(params.cursor, binding);
        if (page.pinned.operation !== 'core.workspace.list')
          throw differentListing();
        return listPage(
          page.pinned,
          page.offset,
          binding.pageSize,
          page.nextCursor,
        );
      }
      return firstPage(
        binding,
        DISCOVER_WORKSPACES,
        context,
        (projection) =>
          projectCoreWorkspaceList(projection, params.scope, binding.pageSize),
        (published) => ({ operation: 'core.workspace.list', ...published }),
      );
    },
    'core.workspace.get': async (
      params: CanopyQueryParams<'core.workspace.get'>,
      context: CanopyHandlerContext,
    ): Promise<CanopyQueryResult<'core.workspace.get'>> => {
      if (params.revision !== undefined) throw unservedCoreWorkspaceRevision();
      checkCoreWorkspaceGetParams(params, authorityId);
      return item(
        workspaceCapture(params.workspaceId, ['manifest']),
        context,
        (projection) =>
          projectCoreWorkspaceGet(projection, params.workspaceId, params.scope),
      );
    },
    'core.worktree.list': async (
      params: CanopyQueryParams<'core.worktree.list'>,
      context: CanopyHandlerContext,
    ): Promise<CanopyQueryResult<'core.worktree.list'>> => {
      checkCoreWorktreeListParams(params, authorityId);
      const workspaceId = params.scope?.workspaceId;
      const binding = listBinding('core.worktree.list', params, context.caller);
      if (params.cursor !== undefined) {
        const page = snapshots.resume(params.cursor, binding);
        if (page.pinned.operation !== 'core.worktree.list')
          throw differentListing();
        return listPage(
          page.pinned,
          page.offset,
          binding.pageSize,
          page.nextCursor,
        );
      }
      return firstPage(
        binding,
        workspaceId
          ? workspaceCapture(
              workspaceId,
              params.scope?.organizationId
                ? ['worktrees', 'manifest']
                : ['worktrees'],
            )
          : DISCOVER_WORKSPACES,
        context,
        (projection) =>
          projectCoreWorktreeList(projection, params.scope, binding.pageSize),
        (published) => ({ operation: 'core.worktree.list', ...published }),
      );
    },
    'core.worktree.get': async (
      params: CanopyQueryParams<'core.worktree.get'>,
      context: CanopyHandlerContext,
    ): Promise<CanopyQueryResult<'core.worktree.get'>> => {
      checkCoreWorktreeGetParams(params, authorityId);
      const workspaceId = params.scope?.workspaceId;
      return item(
        workspaceId
          ? workspaceCapture(
              workspaceId,
              params.scope?.organizationId !== undefined
                ? ['worktrees', 'manifest']
                : ['worktrees'],
            )
          : DISCOVER_WORKSPACES,
        context,
        (projection) =>
          projectCoreWorktreeGet(projection, params.worktreeId, params.scope),
      );
    },
  };

  return {
    handlers,
    stop(): void {
      snapshots.close();
      model.stop();
    },
  };
}
