// ---------------------------------------------------------------------------
// The Archived and deleted page over the web core (CAN-6109).
//
// With `canopy-web-core-client` on, the page lists retained items through
// `core.archive.container.list` and changes them through the container
// operations instead of its `/api/cloud` routes. An item's ids come from the
// summary's `scope`; the `archiveId` stays opaque. A refusal is the
// `CloudRequestError` the route's answer would have been.
// ---------------------------------------------------------------------------

import {
  ArchiveContainerListResultSchema,
  ArchiveContainerUpdateResultSchema,
  type ArchiveContainerSummary,
} from '@canopy/protocol/canopy-core';
import type {
  CloudLifecycleState,
  RetainedItem,
} from '@/lib/cloud/cloud-lifecycle-service';
import { retainedTaskTitle } from '@/lib/cloud-client/cloud-snapshot';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { keyedParams, webCoreRequest } from '../web-core-requests';

const LOAD_FAILED = "Couldn't load archived and deleted items.";
const UPDATE_FAILED = "Couldn't update archived and deleted items.";

/** What a container operation names an item by. */
export interface WebCoreArchiveRef {
  readonly archiveId: string;
  readonly revision: number;
  readonly workspaceId: string;
  /** Archived: the web core deletes only an unlocked (Trash) container. */
  readonly locked: boolean;
}

/** A listed container as the page's retained item. */
export type WebCoreArchivedItem = RetainedItem & {
  readonly archive: WebCoreArchiveRef;
} & (
    | { readonly kind: 'chat' | 'workspace' }
    | {
        readonly kind: 'worktree';
        readonly lifecycleRevision: number;
        readonly checkpointUnavailable: boolean;
      }
  );

function itemOf(container: ArchiveContainerSummary): WebCoreArchivedItem {
  const { scope, revision } = container;
  const externalId =
    container.kind === 'workspace'
      ? scope?.workspaceId
      : container.kind === 'worktree'
        ? scope?.worktreeId
        : scope?.chatId;
  // The web core sets both; a host that does not is not one this page reads.
  if (externalId === undefined || revision === null)
    throw new Error(LOAD_FAILED);
  const item = {
    externalId,
    // An untitled task comes with an empty name (CAN-6792).
    title:
      container.kind === 'work-entry'
        ? retainedTaskTitle(container.name)
        : container.name,
    workspaceExternalId: container.workspaceId,
    workspaceName: container.workspaceName,
    state: container.locked ? 'archived' : 'deleted',
    archivedAtMs: Date.parse(container.archivedAt),
    expiresAtMs:
      container.expiresAt === null ? null : Date.parse(container.expiresAt),
    archive: {
      archiveId: container.archiveId,
      revision,
      workspaceId: container.workspaceId,
      locked: container.locked,
    },
  } as const;
  if (container.kind === 'worktree')
    return {
      ...item,
      kind: 'worktree',
      lifecycleRevision: revision,
      checkpointUnavailable: container.checkpointUnavailable ?? false,
    };
  return {
    ...item,
    kind: container.kind === 'workspace' ? 'workspace' : 'chat',
  };
}

/** Every retained item of the caller, in the route's order. */
export async function listArchivedOverWebCore(
  connection: WebCoreConnection,
): Promise<readonly WebCoreArchivedItem[]> {
  const parsed = ArchiveContainerListResultSchema.safeParse(
    await webCoreRequest(connection, 'core.archive.container.list', {}),
  );
  if (!parsed.success) throw new Error(LOAD_FAILED);
  return parsed.data.containers.map(itemOf);
}

/** The lock change, answering the container's revision after it. */
async function setLocked(
  connection: WebCoreConnection,
  { archiveId, revision: expectedRevision, workspaceId }: WebCoreArchiveRef,
  locked: boolean,
): Promise<number> {
  const parsed = ArchiveContainerUpdateResultSchema.safeParse(
    await webCoreRequest(
      connection,
      'core.archive.container.update',
      keyedParams({ workspaceId, archiveId, locked, expectedRevision }),
    ),
  );
  const revision = parsed.success ? parsed.data.container.revision : null;
  if (revision === null) throw new Error(UPDATE_FAILED);
  return revision;
}

/**
 * The route's lifecycle change as its container operation, fenced by the
 * revision the item was listed at: Archived and Trash are a lock change,
 * active a restore in place, purged a permanent delete. The route purges
 * an Archived item directly; the web core deletes only from the Trash, so
 * it is unlocked first, then deleted at the revision that answered.
 */
export async function changeArchivedOverWebCore(
  connection: WebCoreConnection,
  ref: WebCoreArchiveRef,
  state: CloudLifecycleState,
): Promise<void> {
  const { archiveId, revision: expectedRevision, workspaceId } = ref;
  if (state === 'active')
    await webCoreRequest(
      connection,
      'core.archive.container.restore',
      keyedParams({
        archiveId,
        expectedRevision,
        destinationScope: { workspaceId },
        conflictPolicy: 'fail',
      }),
    );
  else if (state === 'purged')
    await webCoreRequest(
      connection,
      'core.archive.container.delete',
      keyedParams({
        workspaceId,
        archiveId,
        expectedRevision: ref.locked
          ? await setLocked(connection, ref, false)
          : expectedRevision,
      }),
    );
  else await setLocked(connection, ref, state === 'archived');
}
