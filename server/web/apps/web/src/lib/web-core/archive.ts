// ---------------------------------------------------------------------------
// Web core archive (CAN-6109).
//
// `core.archive.container.list`, `.update`, `.restore` and `.delete` over the
// cloud's retained items. An Archived item (kept indefinitely) is a locked container; a Trash
// item (deleted, expiring after its project's retention days) is an unlocked
// one. Lock and unlock are the lifecycle services' archived ⇄ deleted
// transitions, each fenced by the revision the item was listed at, so an item
// restored in between is never archived again. Every change commits its
// receipt in the transaction of the change itself, and every read it makes
// goes through that transaction: a restore or permanent delete leaves the
// archive, so only its receipt can answer a retry, and a lock change answers
// the revision its own write made, never a later one.
// ---------------------------------------------------------------------------

import 'server-only';
import type { z, ZodType } from 'zod';
import {
  CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
  type ArchiveContainerDeleteParams,
  type ArchiveContainerDeleteResult,
  type ArchiveContainerListResult,
  type ArchiveContainerSummary,
  type ArchiveContainerUpdateParams,
  type CanopyWorkspaceScope,
  type CoreArchiveContainerRestoreParams,
  type CoreArchiveContainerRestoreResult,
} from '@canopy/protocol/canopy-core';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-errors';
import type {
  CloudRetainedItems,
  CloudTrashTarget,
  RetainedItem,
} from '@/lib/cloud/cloud-lifecycle-service';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreError,
} from '@/lib/web-core/operations';
import { webCoreDerivedId } from '@/lib/web-core/workspace-lifecycle';
import type { Prisma } from '../../../generated/client';

const updateDefinition =
  CORE_ARCHIVE_INSTRUCTION_DEFINITIONS['core.archive.container.update'];
const restoreDefinition =
  CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS[
    'core.archive.container.restore'
  ];
const deleteDefinition =
  CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS['core.archive.container.delete'];
type UpdateResult = z.output<typeof updateDefinition.result>;
type Kind = ArchiveContainerSummary['kind'];
/** The receipt's transaction, which a restore or delete reads and writes in. */
export type WebCoreArchiveTx = Prisma.TransactionClient;

/** The cloud reads and writes the archive uses; injectable for tests. */
export interface WebCoreArchiveDeps {
  readonly listRetained: (userId: number) => Promise<CloudRetainedItems>;
  /**
   * Moves a retained item between Archived and the Trash, fenced by its
   * revision; false when it was already there under its lock.
   */
  readonly setRetainedIn: (
    tx: WebCoreArchiveTx,
    userId: number,
    target: CloudTrashTarget,
    state: 'archived' | 'deleted',
    expectedRevision: number,
  ) => Promise<boolean>;
  /** `listRetained` in the receipt's transaction. */
  readonly listRetainedIn: (
    tx: WebCoreArchiveTx,
    userId: number,
  ) => Promise<CloudRetainedItems>;
  /** Brings a retained item back in place, fenced by its revision. */
  readonly restoreIn: (
    tx: WebCoreArchiveTx,
    userId: number,
    target: CloudTrashTarget,
    expectedRevision: number,
  ) => Promise<unknown>;
  /** Empty Trash's per-item purge; false when it purged nothing. */
  readonly purgeIn: (
    tx: WebCoreArchiveTx,
    userId: number,
    target: CloudTrashTarget,
    expectedRevision: number,
  ) => Promise<boolean>;
  /** The restored worktree's sandbox check, after the restore commits. */
  readonly verifyRestoredWorktree: (
    userId: number,
    worktreeId: string,
  ) => Promise<void>;
  /** The keyed store whose receipt commits with the change (CAN-4161). */
  readonly withTransactionalIdempotency: <Result>(
    session: WebCoreSession,
    operation: { readonly name: string; readonly result: ZodType<Result> },
    key: string,
    params: unknown,
    run: (tx: WebCoreArchiveTx) => Promise<Result>,
  ) => Promise<Result>;
}

const DEFAULT_DEPS: WebCoreArchiveDeps = {
  // Loaded lazily: the cloud services bring the persistence layer.
  listRetained: async (userId) =>
    (await import('@/lib/cloud/cloud-lifecycle-service')).listRetainedItems(
      userId,
    ),
  setRetainedIn: async (tx, userId, target, state, expectedRevision) => {
    const service = await import('@/lib/cloud/cloud-lifecycle-service');
    if (target.kind === 'chat')
      return service.setChatLifecycleIn(tx, userId, target.externalId, state, {
        expectedRevision,
      });
    if (target.kind === 'workspace')
      return service.setWorkspaceLifecycleIn(
        tx,
        userId,
        target.externalId,
        state,
        { expectedRevision },
      );
    // The route's worktree change also retires its first message; a retained
    // worktree's was retired when it was archived.
    return service.setWorktreeLifecycleIn(tx, userId, target.externalId, {
      state,
      expectedRevision,
    });
  },
  listRetainedIn: async (tx, userId) =>
    (await import('@/lib/cloud/cloud-lifecycle-service')).listRetainedItems(
      userId,
      tx,
    ),
  restoreIn: async (tx, userId, target, expectedRevision) => {
    const service = await import('@/lib/cloud/cloud-lifecycle-service');
    if (target.kind === 'chat')
      return service.setChatLifecycleIn(
        tx,
        userId,
        target.externalId,
        'active',
        { expectedRevision },
      );
    if (target.kind === 'workspace')
      return service.setWorkspaceLifecycleIn(
        tx,
        userId,
        target.externalId,
        'active',
        { expectedRevision },
      );
    return service.setWorktreeLifecycleIn(tx, userId, target.externalId, {
      state: 'active',
      expectedRevision,
    });
  },
  purgeIn: async (tx, userId, target, expectedRevision) =>
    (await import('@/lib/cloud/cloud-lifecycle-service')).purgeTrashItemIn(
      tx,
      userId,
      target,
      { expectedRevision },
    ),
  verifyRestoredWorktree: async (userId, worktreeId) =>
    (await import('@/lib/cloud/cloud-worktrees')).verifyRestoredCloudWorktree(
      userId,
      worktreeId,
    ),
  withTransactionalIdempotency: async (session, operation, key, params, run) =>
    (await import('@/lib/web-core/idempotency')).withTransactionalIdempotency(
      session,
      operation,
      key,
      params,
      run,
    ),
};

/** A listed item as the container it is, with what its writes need. */
interface Listed {
  readonly kind: Kind;
  readonly externalId: string;
  readonly revision: number;
  readonly summary: ArchiveContainerSummary;
  /** A task with no title (CAN-6792). */
  readonly untitled: boolean;
}

/** What a caller below list revision 2 reads for an untitled task. */
const UNTITLED_TASK_NAME = 'Untitled chat';

// The archive id names the item's kind, so one id never reaches two tables.
const archiveIdOf = (kind: Kind, externalId: string): string =>
  `${kind}:${externalId}`;

const iso = (ms: number): string => new Date(ms).toISOString();

/** The item's own ids: its project, and its worktree or task. */
function scopeOf(
  kind: Kind,
  workspaceId: string,
  externalId: string,
): CanopyWorkspaceScope {
  if (kind === 'workspace') return { workspaceId };
  if (kind === 'worktree') return { workspaceId, worktreeId: externalId };
  return { workspaceId, chatId: externalId };
}

function summaryOf(
  kind: Kind,
  item: RetainedItem,
  revision: number,
  checkpointUnavailable?: boolean,
): ArchiveContainerSummary {
  const locked = item.state === 'archived';
  return {
    archiveId: archiveIdOf(kind, item.externalId),
    kind,
    workspaceId: item.workspaceExternalId,
    workspaceName: item.workspaceName,
    revision,
    // The name older callers read for a task with no title (CAN-6792).
    name:
      kind === 'work-entry' && item.title === ''
        ? UNTITLED_TASK_NAME
        : item.title,
    branchName: null,
    archivedAt: iso(item.archivedAtMs),
    expiresAt: item.expiresAtMs === null ? null : iso(item.expiresAtMs),
    locked,
    // The cloud keeps no lock time: an Archived item is locked since its archive.
    lockedAt: locked ? iso(item.archivedAtMs) : null,
    // The cloud counts no chats or executions per retained item.
    chatCount: 0,
    archivedChatCount: 0,
    executionCount: 0,
    partiallyRestored: false,
    ...(checkpointUnavailable === undefined ? {} : { checkpointUnavailable }),
    scope: scopeOf(kind, item.workspaceExternalId, item.externalId),
  };
}

/** Every retained item of the caller, as the flag-off Trash page lists it. */
async function listedItems(
  deps: WebCoreArchiveDeps,
  userId: number,
  tx?: WebCoreArchiveTx,
): Promise<readonly Listed[]> {
  const items =
    tx === undefined
      ? await deps.listRetained(userId)
      : await deps.listRetainedIn(tx, userId);
  return [
    ...items.workspaces.map(
      (item): Listed => ({
        kind: 'workspace',
        externalId: item.externalId,
        revision: item.revision,
        summary: summaryOf('workspace', item, item.revision),
        untitled: false,
      }),
    ),
    ...items.chats.map(
      (item): Listed => ({
        kind: 'work-entry',
        externalId: item.externalId,
        revision: item.revision,
        summary: summaryOf('work-entry', item, item.revision),
        untitled: item.title === '',
      }),
    ),
    ...items.worktrees.map(
      (item): Listed => ({
        kind: 'worktree',
        externalId: item.externalId,
        revision: item.lifecycleRevision,
        summary: summaryOf(
          'worktree',
          item,
          item.lifecycleRevision,
          item.checkpointUnavailable,
        ),
        untitled: false,
      }),
    ),
  ];
}

function invalidWorkspace(): WebCoreError {
  return refuse('invalid_argument', 'Not a valid project id.', {
    code: 'core.archive.workspace.invalid',
  });
}

function containerNotFound(): WebCoreError {
  return refuse('not_found', 'Archived item not found.', {
    code: 'core.archive.container.notFound',
  });
}

function revisionConflict(): WebCoreError {
  return refuse('conflict', 'The item changed. Reread and retry.', {
    code: 'core.archive.revisionConflict',
    retry: { kind: 'after_refresh', resource: 'core.archive' },
  });
}

function projectOf(workspaceId: string): string {
  if (!isUuid(workspaceId)) throw invalidWorkspace();
  return canonicalizeUuid(workspaceId);
}

export async function listWebCoreArchive(
  session: WebCoreSession,
  params: { readonly workspaceId?: string; readonly revision?: number },
  deps: WebCoreArchiveDeps = DEFAULT_DEPS,
): Promise<ArchiveContainerListResult> {
  const project =
    params.workspaceId === undefined ? null : projectOf(params.workspaceId);
  const listed = await listedItems(deps, session.user.id);
  // Revision 2 sends an untitled task's empty name, for the client to label
  // as its sidebar does (CAN-6792).
  const emptyUntitled =
    params.revision === CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION;
  return {
    workspaceId: project,
    containers: listed
      .map((item) =>
        emptyUntitled && item.untitled
          ? { ...item.summary, name: '' }
          : item.summary,
      )
      .filter((summary) => project === null || summary.workspaceId === project),
  };
}

/** A cloud refusal of the lock change as the catalog's typed error. */
function archiveRefusal(error: unknown): WebCoreError {
  if (error instanceof CloudNotFoundError) return containerNotFound();
  if (
    error instanceof CloudLifecycleConflictError ||
    (error instanceof CloudWorktreeError &&
      error.code === 'cloud-worktree-changed')
  )
    return revisionConflict();
  if (error instanceof CloudWorktreeError)
    return refuse('failed_precondition', error.message, {
      details: { reason: 'cloud_refused', cloudCode: error.code },
      retry: { kind: 'after_refresh', resource: 'core.archive' },
    });
  throw error;
}

const targetOf = (item: Listed): CloudTrashTarget => ({
  kind: item.kind === 'work-entry' ? 'chat' : item.kind,
  externalId: item.externalId,
});

export async function updateWebCoreArchive(
  session: WebCoreSession,
  params: ArchiveContainerUpdateParams,
  deps: WebCoreArchiveDeps = DEFAULT_DEPS,
): Promise<UpdateResult> {
  const project = projectOf(params.workspaceId);
  return deps.withTransactionalIdempotency(
    session,
    { name: 'core.archive.container.update', result: updateDefinition.result },
    params._meta.idempotencyKey,
    params,
    async (tx) => {
      const userId = session.user.id;
      const item = (await listedItems(deps, userId, tx)).find(
        (entry) =>
          entry.summary.archiveId === params.archiveId &&
          entry.summary.workspaceId === project,
      );
      // Only a retained item is a container: an active one is never archived here.
      if (!item) throw containerNotFound();
      // A stale revision is a conflict even when the item is already in the
      // asked state: the caller acts on a row that changed since it saw it
      // (a permanent delete unlocks first).
      if (
        params.expectedRevision !== undefined &&
        params.expectedRevision !== item.revision
      )
        throw revisionConflict();
      // Already in the asked state: nothing to write.
      if (item.summary.locked === params.locked)
        return { container: item.summary };
      const wrote = await deps
        .setRetainedIn(
          tx,
          userId,
          targetOf(item),
          params.locked ? 'archived' : 'deleted',
          item.revision,
        )
        .catch((error: unknown) => {
          throw archiveRefusal(error);
        });
      // Moved there since the read above, by another change: not this one.
      if (!wrote) throw revisionConflict();
      const after = (await listedItems(deps, userId, tx)).find(
        (entry) => entry.summary.archiveId === params.archiveId,
      );
      if (!after) throw containerNotFound();
      return { container: after.summary };
    },
  );
}

/** What a web core restore brings back: the item's own scope. */
const restoredScopeOf = (item: Listed): CanopyWorkspaceScope =>
  scopeOf(item.kind, item.summary.workspaceId, item.externalId);

// The restore declares no container code: its not found carries none.
const restoreNotFound = (): WebCoreError =>
  refuse('not_found', 'Archived item not found.');

function notInPlace(): WebCoreError {
  return refuse(
    'capability_unavailable',
    'The web core restores an archived item only in place, into its own project.',
    { details: { unsupported: ['destinationScope', 'conflictPolicy'] } },
  );
}

/** The project a restore names: its `workspaceId` and nothing else. */
function restoreProjectOf(params: CoreArchiveContainerRestoreParams): string {
  const { workspaceId, ...rest } = params.destinationScope;
  if (
    params.conflictPolicy !== 'fail' ||
    workspaceId === undefined ||
    !isUuid(workspaceId) ||
    Object.values(rest).some((value) => value !== undefined)
  )
    throw notInPlace();
  return canonicalizeUuid(workspaceId);
}

export async function restoreWebCoreArchive(
  session: WebCoreSession,
  params: CoreArchiveContainerRestoreParams,
  deps: WebCoreArchiveDeps = DEFAULT_DEPS,
): Promise<CoreArchiveContainerRestoreResult> {
  const project = restoreProjectOf(params);
  const userId = session.user.id;
  const key = params._meta.idempotencyKey;
  // Set only when this call restored a worktree, never on a replay.
  let restoredWorktree: string | null = null;
  const answer = await deps.withTransactionalIdempotency(
    session,
    {
      name: 'core.archive.container.restore',
      result: restoreDefinition.result,
    },
    key,
    params,
    async (tx) => {
      const listed = await listedItems(deps, userId, tx);
      const item = listed.find(
        (entry) => entry.summary.archiveId === params.archiveId,
      );
      if (!item) throw restoreNotFound();
      if (item.summary.workspaceId !== project) throw notInPlace();
      if (params.expectedRevision !== item.revision) throw revisionConflict();
      // Beneath a retained project, the item comes back with the project.
      if (
        item.kind !== 'workspace' &&
        listed.some(
          (entry) => entry.kind === 'workspace' && entry.externalId === project,
        )
      )
        throw refuse('failed_precondition', 'Restore the project first.', {
          retry: { kind: 'after_refresh', resource: 'core.archive' },
        });
      try {
        await deps.restoreIn(tx, userId, targetOf(item), item.revision);
      } catch (error) {
        // Purged between the read and its lock.
        if (error instanceof CloudNotFoundError) throw restoreNotFound();
        throw archiveRefusal(error);
      }
      if (item.kind === 'worktree') restoredWorktree = item.externalId;
      return {
        operation: {
          operationId: webCoreDerivedId(
            session.principalId,
            'core.archive.container.restore',
            key,
            'operation',
          ),
          kind: 'core.archive.container.restore',
          status: 'completed' as const,
        },
        restoredScope: restoredScopeOf(item),
      };
    },
  );
  if (restoredWorktree !== null)
    await deps.verifyRestoredWorktree(userId, restoredWorktree);
  return answer;
}

export function deleteWebCoreArchive(
  session: WebCoreSession,
  params: ArchiveContainerDeleteParams,
  deps: WebCoreArchiveDeps = DEFAULT_DEPS,
): Promise<ArchiveContainerDeleteResult> {
  const project = projectOf(params.workspaceId);
  const userId = session.user.id;
  return deps.withTransactionalIdempotency(
    session,
    { name: 'core.archive.container.delete', result: deleteDefinition.result },
    params._meta.idempotencyKey,
    params,
    async (tx) => {
      const item = (await listedItems(deps, userId, tx)).find(
        (entry) =>
          entry.summary.archiveId === params.archiveId &&
          entry.summary.workspaceId === project,
      );
      if (!item) throw containerNotFound();
      if (item.summary.locked)
        throw refuse(
          'failed_precondition',
          'The item is Archived. Move it to the Trash first.',
          {
            code: 'core.archive.locked',
            retry: { kind: 'after_refresh', resource: 'core.archive' },
          },
        );
      if (params.expectedRevision !== item.revision) throw revisionConflict();
      let purged: boolean;
      try {
        purged = await deps.purgeIn(tx, userId, targetOf(item), item.revision);
      } catch (error) {
        throw archiveRefusal(error);
      }
      // It changed between the read and its lock: reread and retry.
      if (!purged) throw revisionConflict();
      return {
        archiveId: item.summary.archiveId,
        deleted: true as const,
        revision: item.revision,
      };
    },
  );
}

export const WEB_CORE_ARCHIVE_OPERATIONS = {
  // The connection route serves the web core behind `canopy-cloud-agents`;
  // these read and change only the caller's own retained items, which the
  // flag-off Trash page already lists and changes, so they need no own gate.
  'core.archive.container.list': defineWebCoreOperation(
    'core.archive.container.list',
    CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'],
    ({ session, params }) => listWebCoreArchive(session, params),
  ),
  'core.archive.container.update': defineWebCoreOperation(
    'core.archive.container.update',
    updateDefinition,
    ({ session, params }) => updateWebCoreArchive(session, params),
  ),
  'core.archive.container.restore': defineWebCoreOperation(
    'core.archive.container.restore',
    restoreDefinition,
    ({ session, params }) => restoreWebCoreArchive(session, params),
  ),
  'core.archive.container.delete': defineWebCoreOperation(
    'core.archive.container.delete',
    deleteDefinition,
    ({ session, params }) => deleteWebCoreArchive(session, params),
  ),
};
