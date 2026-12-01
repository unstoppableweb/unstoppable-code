// ---------------------------------------------------------------------------
// Web core `core.workspace.reorder` (CAN-5710).
//
// The sidebar's project move over the cloud reorder the REST route uses
// (`reorderWorkspaces`), among the caller's own projects only. The move is
// among `visibleWorkspaceIds`; every other project keeps its slot. It is
// relative, so it commits in one transaction with its keyed outcome: a retry
// after a lost answer replays it instead of moving again. Cloud ordering is
// last-write-wins with no collection revision, so an `expectedRevision` is
// refused rather than ignored.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import {
  CanopyRequestMetadataSchema,
  CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
  CoreWorkspaceReorderParamsSchema,
  type CoreWorkspaceReorderParams,
  type CoreWorkspaceReorderResult,
} from '@canopy/protocol/canopy-core';
import type { Prisma } from '../../../generated/client';
import type { WebCoreSession } from '@/lib/web-core/connections';
import type { withTransactionalIdempotency } from '@/lib/web-core/idempotency';
import { defineWebCoreOperation, refuse } from '@/lib/web-core/operations';
import { write } from '@/lib/web-core/workspace-commands';

const reorder =
  CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS['core.workspace.reorder'];

// The W5 params leave `_meta` to a host that splits it off; this transport
// keeps a keyed call's `_meta` in its params.
const ReorderParamsSchema = CoreWorkspaceReorderParamsSchema.extend({
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});
type ReorderParams = CoreWorkspaceReorderParams & {
  readonly _meta: { readonly idempotencyKey: string };
};

export interface WebCoreWorkspaceReorderDeps {
  /** Writes through `tx`, which also stores the keyed outcome. */
  readonly reorderWorkspaces: (
    tx: Prisma.TransactionClient,
    userId: number,
    activeWorkspaceId: string,
    overWorkspaceId: string,
    visibleWorkspaceIds: readonly string[],
  ) => Promise<void>;
  /** The move is relative, so it and its outcome commit together. */
  readonly withIdempotency: typeof withTransactionalIdempotency;
}

const DEFAULT_DEPS: WebCoreWorkspaceReorderDeps = {
  // Loaded lazily: the cloud services bring the persistence layer.
  reorderWorkspaces: async (tx, userId, active, over, visible) =>
    (await import('@/lib/cloud/cloud-service')).reorderWorkspacesInTransaction(
      tx,
      userId,
      active,
      over,
      visible,
    ),
  withIdempotency: async (session, operation, key, params, run) =>
    (await import('@/lib/web-core/idempotency')).withTransactionalIdempotency(
      session,
      operation,
      key,
      params,
      run,
    ),
};

export async function reorderWebCoreWorkspaces(
  session: WebCoreSession,
  params: ReorderParams,
  deps: WebCoreWorkspaceReorderDeps = DEFAULT_DEPS,
): Promise<CoreWorkspaceReorderResult> {
  if (params.expectedRevision !== undefined)
    throw refuse(
      'capability_unavailable',
      'This core keeps no workspaces revision to check.',
      { details: { unsupported: ['expectedRevision'] } },
    );
  return deps.withIdempotency(
    session,
    { name: 'core.workspace.reorder', result: reorder.result },
    params._meta.idempotencyKey,
    params,
    async (tx) => {
      // A project that is not the caller's, or not shown, is not found.
      await write('core.workspace', () =>
        deps.reorderWorkspaces(
          tx,
          session.user.id,
          params.activeWorkspaceId,
          params.overWorkspaceId,
          params.visibleWorkspaceIds,
        ),
      );
      return { acknowledged: true as const };
    },
  );
}

export const WEB_CORE_WORKSPACE_REORDER_OPERATIONS = {
  'core.workspace.reorder': defineWebCoreOperation(
    'core.workspace.reorder',
    { ...reorder, params: ReorderParamsSchema },
    ({ session, params }) => reorderWebCoreWorkspaces(session, params),
  ),
};
