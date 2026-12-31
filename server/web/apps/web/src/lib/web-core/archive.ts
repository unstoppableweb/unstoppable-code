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
export type WebCoreArchiveTx = Prisma.TransactionClient;

export interface WebCoreArchiveDeps {
  readonly listRetained: (userId: number) => Promise<CloudRetainedItems>;
  readonly setRetainedIn: (
    tx: WebCoreArchiveTx,
    userId: number,
    target: CloudTrashTarget,
    state: 'archived' | 'deleted',
    expectedRevision: number,
  ) => Promise<boolean>;
  readonly listRetainedIn: (
    tx: WebCoreArchiveTx,
    userId: number,
  ) => Promise<CloudRetainedItems>;
  readonly restoreIn: (
    tx: WebCoreArchiveTx,
    userId: number,
    target: CloudTrashTarget,
    expectedRevision: number,
  ) => Promise<unknown>;
  readonly purgeIn: (
    tx: WebCoreArchiveTx,
    userId: number,
    target: CloudTrashTarget,
    expectedRevision: number,
  ) => Promise<boolean>;
  readonly verifyRestoredWorktree: (
    userId: number,
    worktreeId: string,
  ) => Promise<void>;
  readonly withTransactionalIdempotency: <Result>(
    session: WebCoreSession,
    operation: { readonly name: string; readonly result: ZodType<Result> },
    key: string,
    params: unknown,
    run: (tx: WebCoreArchiveTx) => Promise<Result>,
  ) => Promise<Result>;
}

const DEFAULT_DEPS: WebCoreArchiveDeps = {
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

interface Listed {
  readonly kind: Kind;
  readonly externalId: string;
  readonly revision: number;
  readonly summary: ArchiveContainerSummary;
  readonly untitled: boolean;
}

const UNTITLED_TASK_NAME = 'Untitled chat';

const archiveIdOf = (kind: Kind, externalId: string): string =>
  `${kind}:${externalId}`;

const iso = (ms: number): string => new Date(ms).toISOString();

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
    name:
      kind === 'work-entry' && item.title === ''
        ? UNTITLED_TASK_NAME
        : item.title,
    branchName: null,
    archivedAt: iso(item.archivedAtMs),
    expiresAt: item.expiresAtMs === null ? null : iso(item.expiresAtMs),
    locked,
    lockedAt: locked ? iso(item.archivedAtMs) : null,
    chatCount: 0,
    archivedChatCount: 0,
    executionCount: 0,
    partiallyRestored: false,
    ...(checkpointUnavailable === undefined ? {} : { checkpointUnavailable }),
    scope: scopeOf(kind, item.workspaceExternalId, item.externalId),
  };
}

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
    ...items.workspaces.map((item): Listed => ({
      kind: 'workspace',
      externalId: item.externalId,
      revision: item.revision,
      summary: summaryOf('workspace', item, item.revision),
      untitled: false,
    })),
    ...items.chats.map((item): Listed => ({
      kind: 'work-entry',
      externalId: item.externalId,
      revision: item.revision,
      summary: summaryOf('work-entry', item, item.revision),
      untitled: item.title === '',
    })),
    ...items.worktrees.map((item): Listed => ({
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
    })),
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
      if (!item) throw containerNotFound();
      if (
        params.expectedRevision !== undefined &&
        params.expectedRevision !== item.revision
      )
        throw revisionConflict();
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
      if (!wrote) throw revisionConflict();
      const after = (await listedItems(deps, userId, tx)).find(
        (entry) => entry.summary.archiveId === params.archiveId,
      );
      if (!after) throw containerNotFound();
      return { container: after.summary };
    },
  );
}

const restoredScopeOf = (item: Listed): CanopyWorkspaceScope =>
  scopeOf(item.kind, item.summary.workspaceId, item.externalId);

const restoreNotFound = (): WebCoreError =>
  refuse('not_found', 'Archived item not found.');

function notInPlace(): WebCoreError {
  return refuse(
    'capability_unavailable',
    'The web core restores an archived item only in place, into its own project.',
    { details: { unsupported: ['destinationScope', 'conflictPolicy'] } },
  );
}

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
