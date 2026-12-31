import { randomUUID } from 'node:crypto';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  notServed,
  toArchiveContainerSummary,
} from '@canopy/core-runtime/node/archive/core-archive-list';
import { createDaemonArchiveWorkspaceNames } from '@canopy/core-runtime/node/archive/daemon-archive-reads';
import { isDesktopPeerCaller } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import { deriveCoreLifecycleOperationId } from '@canopy/core-runtime/node/workspace/lifecycle-commands';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { KeyedAsyncLock } from '@canopy/core-runtime/node/keyed-async-lock';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import { renameReplacing } from '@canopy/core-runtime/node/rename-replacing';
import { isErrnoException } from '@canopy/core-runtime/node/type-guards';
import {
  evaluateDaemonStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { isArchivedContainerExpired } from '@canopy/protocol/archive-retention';
import {
  ARCHIVE_STORAGE_GRANT,
  CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CoreWorktreeCommandResultSchema,
  type CoreArchiveContainerRestoreResult,
  type CoreWorktreeDeleteResult,
  type CoreWorktreeCommandResult,
  CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS,
  type ArchiveContainerDeleteResult,
  type ArchiveContainerSummary,
  type ArchiveStorageTarget,
} from '@canopy/protocol/canopy-core';
import { removeConfinedArchiveContainerDirectory } from './archive-delete';
import type { ArchivedManifest } from './archive-reads-source';
import {
  changed,
  resolveTarget,
  type ResolvedTarget,
} from './archive-storage-target';
import { expiredArchiveCleanupService } from './expired-work-entry-archives';

interface StorageOptions {
  readonly dataRoot: string;
  readonly authorityId: string;
  readonly platform: PlatformOperatingSystem;
  readonly ownership?: readonly StorageOwnershipRow[];
}

function missing(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.archive.container.notFound',
    message: 'Archived container not found.',
    retry: { kind: 'never' },
  });
}

function checkActive(context: CanopyHandlerContext): void {
  if (
    context.signal.reason === 'deadline' ||
    (context.metadata.deadlineAt &&
      Date.parse(context.metadata.deadlineAt) <= Date.now())
  ) {
    throw new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: 'Archive write deadline elapsed.',
      retry: { kind: 'same_idempotency_key' },
    });
  }
  if (context.signal.aborted) {
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'Archive write cancelled.',
      retry: { kind: 'never' },
    });
  }
}

const publicationDefinitions = {
  'core.worktree.archive':
    CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.archive'],
  'core.worktree.delete':
    CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.delete'],
  ...CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS,
};

type Handlers = CanopyDispatcherInstructionHandlerMap<
  typeof publicationDefinitions &
    typeof CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS &
    typeof CORE_ARCHIVE_INSTRUCTION_DEFINITIONS &
    typeof CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS
>;

async function setLocked(
  options: StorageOptions,
  target: ArchiveStorageTarget,
  resolved: ResolvedTarget,
  locked: boolean,
  context: CanopyHandlerContext,
): Promise<{ changed: boolean }> {
  const { manifest, directory, path } = resolved;
  const now = Date.now();
  if (isArchivedContainerExpired(manifest, now)) throw missing();
  if (locked === (manifest.lockedAt !== undefined)) return { changed: false };
  if (locked) manifest.lockedAt = new Date(now).toISOString();
  else {
    delete manifest.lockedAt;
    manifest.expiresAt = new Date(
      now + manifest.retentionDays * 86_400_000,
    ).toISOString();
  }
  const temp = join(directory, `.container-${randomUUID()}.tmp`);
  checkActive(context);
  const handle = await open(temp, 'wx', 0o600);
  let installed = false;
  try {
    try {
      await handle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameReplacing(temp, path, {
      platform: options.platform,
      rename: async (from, to) => {
        await resolveTarget(options.dataRoot, target);
        checkActive(context);
        context.markDispatched?.();
        await rename(from, to);
      },
    });
    installed = true;
    await flushDirectory(directory);
    return { changed: true };
  } finally {
    if (!installed) await unlink(temp).catch(() => undefined);
  }
}

async function removeArchive(
  target: ArchiveStorageTarget & { onlyIfDeleted: boolean },
  resolved: ResolvedTarget,
  context: CanopyHandlerContext,
): Promise<void> {
  if (target.onlyIfDeleted && resolved.manifest.lockedAt !== undefined)
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.archive.locked',
      message: 'Archive is locked.',
      retry: { kind: 'never' },
    });
  context.markDispatched?.();
  await removeConfinedArchiveContainerDirectory({
    archiveRootPath: resolved.root,
    canonicalArchiveRoot: resolved.root,
    archiveRootIdentity: resolved.archiveRootIdentity,
    containerDirPath: resolved.directory,
    containerIdentity: resolved.containerIdentity,
    archiveId: target.archiveId,
  });
}

export function createArchiveStorageHandlers(
  options: StorageOptions,
  locks = new KeyedAsyncLock(),
): Handlers {
  const reusedError = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'conflict',
      message: 'Archive write key reused with different parameters.',
      retry: { kind: 'never' },
    });
  const updates = new KeyedOutcomes<{ changed: boolean }>({ reusedError });
  const workspaceName = createDaemonArchiveWorkspaceNames(options.dataRoot);
  const lockCommands = new KeyedOutcomes<{
    container: ArchiveContainerSummary;
  }>({ reusedError });
  const deleteCommands = new KeyedOutcomes<ArchiveContainerDeleteResult>({
    reusedError,
  });
  const purges = new KeyedOutcomes<{ deleted: true }>({ reusedError });
  const archives = new KeyedOutcomes<CoreWorktreeCommandResult>({
    reusedError,
  });
  const retainedDeletes = new KeyedOutcomes<CoreWorktreeDeleteResult>({
    reusedError,
  });
  const restores = new KeyedOutcomes<CoreArchiveContainerRestoreResult>({
    reusedError,
  });

  function admit(context: CanopyHandlerContext): void {
    if (
      context.caller.authorityId !== options.authorityId ||
      !context.caller.grants.includes(ARCHIVE_STORAGE_GRANT)
    ) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: 'core.archive.foreignAuthority',
        message: 'Archive writes require this desktop.',
        retry: { kind: 'never' },
      });
    }
    if (
      !evaluateDaemonStorageWrite(
        'archived_containers',
        options.ownership ?? STORAGE_OWNERSHIP,
        options.platform,
      ).allowed
    ) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'Archive storage unavailable.',
        retry: { kind: 'never' },
      });
    }
    checkActive(context);
  }

  async function commit<T>(
    context: CanopyHandlerContext,
    request: ArchiveStorageTarget & { _meta?: unknown },
    outcomes: KeyedOutcomes<T>,
    write: (resolved: ResolvedTarget) => Promise<T>,
  ): Promise<T> {
    admit(context);
    const { _meta, ...target } = request;
    void _meta;
    return outcomes.run(context, target, () =>
      locks.run(target.workspaceId, async () => {
        checkActive(context);
        try {
          const resolved = await resolveTarget(options.dataRoot, target);
          checkActive(context);
          return await write(resolved);
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          if (isErrnoException(error) && error.code === 'ENOENT')
            throw missing();
          throw new CanopyOperationError(
            {
              kind: 'internal',
              message: 'Archive storage write failed.',
              retry: { kind: 'never' },
            },
            error,
          );
        }
      }),
    );
  }
  async function publish<T>(
    context: CanopyHandlerContext,
    workspaceId: string | undefined,
    request: object,
    outcomes: KeyedOutcomes<T>,
    result: (manifest: ArchivedManifest) => T,
  ): Promise<T> {
    const publication = context.metadata.archivePublication;
    if (!publication || !workspaceId || !isDesktopPeerCaller(context.caller))
      throw notServed('archivePublication', 'A prepared archive is required.');
    const {
      archiveId,
      appManaged,
      createdAt,
      stageId,
      revision,
      previousRevision,
    } = publication;
    const target = {
      workspaceId,
      archiveId,
      appManaged,
      expectedCreatedAt: createdAt,
      expectedRevision: revision,
    };
    admit(context);
    try {
      return await outcomes.run(context, { request, publication }, () =>
        locks.run(workspaceId, async () => {
          checkActive(context);
          const filename = `.container-${stageId}.tmp`;
          const readStage = (): Promise<ResolvedTarget> =>
            resolveTarget(options.dataRoot, target, filename);
          let staged: ResolvedTarget;
          try {
            staged = await readStage();
          } catch (error) {
            if (!isErrnoException(error) || error.code !== 'ENOENT')
              throw error;
            const installed = await resolveTarget(options.dataRoot, target);
            return result(installed.manifest);
          }
          const answer = result(staged.manifest);
          const path = join(staged.directory, 'container.json');
          await renameReplacing(staged.path, path, {
            platform: options.platform,
            rename: async (from, to) => {
              if (previousRevision === null) {
                try {
                  await lstat(to);
                  throw changed();
                } catch (error) {
                  if (!isErrnoException(error) || error.code !== 'ENOENT')
                    throw error;
                }
              } else {
                const previous = await resolveTarget(options.dataRoot, {
                  ...target,
                  expectedRevision: previousRevision,
                });
                if (
                  previous.manifest.kind !== staged.manifest.kind ||
                  previous.manifest.restoredTo ||
                  (previous.manifest.lockedAt !== undefined &&
                    staged.manifest.lockedAt === undefined &&
                    !staged.manifest.restoredTo)
                )
                  throw changed();
              }
              await readStage();
              checkActive(context);
              context.markDispatched?.();
              await rename(from, to);
            },
          });
          await flushDirectory(staged.directory);
          return answer;
        }),
      );
    } catch (error) {
      if (error instanceof CanopyOperationError && !error.payload.code)
        throw error;
      const conflict =
        error instanceof CanopyOperationError ||
        (isErrnoException(error) && error.code === 'ENOENT');
      throw new CanopyOperationError(
        {
          kind: conflict ? 'conflict' : 'internal',
          message: conflict
            ? 'The prepared archive changed.'
            : 'Archive publication failed.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
  }

  function archivedRow(
    manifest: ArchivedManifest,
    worktreeId: string,
    expectedCreatedAt: string | undefined,
    locked: boolean,
  ): CoreWorktreeCommandResult {
    const row = manifest.originalWorktree;
    if (
      manifest.kind !== 'worktree' ||
      !row ||
      row.uuid !== worktreeId ||
      row.createdAt !== expectedCreatedAt ||
      manifest.createdAt !== expectedCreatedAt ||
      manifest.restoredTo ||
      (manifest.lockedAt !== undefined) !== locked
    )
      throw changed();
    return CoreWorktreeCommandResultSchema.parse({
      workspaceId: manifest.projectId,
      worktreeId,
      name: row.label || row.branchName,
      branch: row.branchName,
      baseBranch: row.trackedBaseBranch ?? null,
      state: 'archived',
      createdAt: row.createdAt,
    });
  }

  return {
    'core.worktree.archive': (params, context) => {
      const {
        scope,
        archived,
        worktreeId,
        expectedRevision,
        expectedCreatedAt,
        ...cloud
      } = params;
      if (
        !archived ||
        expectedRevision !== 0 ||
        !scope ||
        Object.keys(scope).length !== 1 ||
        Object.values(cloud).some((value) => value !== undefined)
      )
        throw notServed(
          'archive',
          'Only a prepared local archive can be published.',
        );
      return publish(context, scope.workspaceId, params, archives, (manifest) =>
        archivedRow(manifest, worktreeId, expectedCreatedAt, true),
      );
    },
    'core.worktree.delete': (params, context) => {
      const { _meta, ...request } = params;
      const { scope, worktreeId, expectedRevision, expectedCreatedAt, force } =
        request;
      if (
        force ||
        expectedRevision !== 0 ||
        !scope ||
        Object.keys(scope).length !== 1
      )
        throw notServed(
          'delete',
          'Only a prepared local deletion can be published.',
        );
      return publish(
        context,
        scope.workspaceId,
        request,
        retainedDeletes,
        (manifest) => {
          archivedRow(manifest, worktreeId, expectedCreatedAt, false);
          const kind = 'core.worktree.delete';
          return {
            operationId: deriveCoreLifecycleOperationId(
              context.caller.principalId,
              kind,
              _meta.idempotencyKey,
            ),
            kind,
            status: 'completed' as const,
          };
        },
      );
    },
    'core.archive.container.restore': (params, context) => {
      const { _meta, ...request } = params;
      const { destinationScope, archiveId, expectedRevision, conflictPolicy } =
        request;
      const publication = context.metadata.archivePublication;
      if (
        conflictPolicy !== 'fail' ||
        expectedRevision !== 0 ||
        Object.keys(destinationScope).length !== 1 ||
        publication?.archiveId !== archiveId ||
        !publication.previousRevision
      )
        throw notServed(
          'restore',
          'Only a prepared local restore can be published.',
        );
      return publish(
        context,
        destinationScope.workspaceId,
        request,
        restores,
        (manifest) => {
          const destination = manifest.restoredTo;
          if (
            !destination ||
            destination.kind !== manifest.kind ||
            !isValidId(destination.id) ||
            (manifest.version === 3 && manifest.restoreStaging)
          )
            throw changed();
          const kind = 'core.archive.container.restore';
          return {
            operation: {
              operationId: deriveCoreLifecycleOperationId(
                context.caller.principalId,
                kind,
                _meta.idempotencyKey,
              ),
              kind,
              status: 'completed' as const,
            },
            restoredScope: {
              workspaceId: manifest.projectId,
              worktreeId: destination.id,
            },
          };
        },
      );
    },
    'core.archive.container.update': async (params, context) => {
      const { workspaceId, archiveId, locked, prepared } = params;
      if (!prepared)
        throw notServed('prepared', 'Archive preparation is required.');
      if (params.expectedRevision !== undefined)
        throw notServed(
          'expectedRevision',
          'This desktop keeps no revision per archived container.',
        );
      const target = { ...prepared, workspaceId, archiveId, locked };
      return commit(context, target, lockCommands, async (resolved) => {
        const name = await workspaceName(workspaceId);
        checkActive(context);
        await setLocked(options, target, resolved, locked, context);
        return {
          container: toArchiveContainerSummary(
            resolved.manifest,
            workspaceId,
            name ?? workspaceId,
          ),
        };
      });
    },
    'core.archive.container.delete': async (params, context) => {
      const { workspaceId, archiveId, prepared } = params;
      if (!prepared)
        throw notServed('prepared', 'Archive preparation is required.');
      if (params.expectedRevision !== 0)
        throw notServed(
          'expectedRevision',
          'This desktop keeps no revision per archived container.',
        );
      const target = { ...prepared, workspaceId, archiveId };
      return commit(context, target, deleteCommands, async (resolved) => {
        await removeArchive(target, resolved, context);
        return { archiveId, deleted: true, revision: 0 };
      });
    },
    'core.archive.container.setLocked': (target, context) =>
      commit(context, target, updates, (resolved) =>
        setLocked(options, target, resolved, target.locked, context),
      ),
    'core.archive.container.purge': (target, context) =>
      commit(context, target, purges, async (resolved) => {
        await removeArchive(target, resolved, context);
        return { deleted: true };
      }),
  };
}

export function createDaemonArchiveStorageModule(
  options: StorageOptions,
  prepared: boolean,
): RuntimeModule {
  const locks = new KeyedAsyncLock();
  const handlers = createArchiveStorageHandlers(options, locks);
  const services = [expiredArchiveCleanupService({ ...options, locks })];
  if (prepared) {
    return defineRuntimeModule({
      name: 'core.archive.storage',
      plane: 'core',
      services,
      definitions: {
        queries: {},
        instructions: {
          ...publicationDefinitions,
          ...CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS,
          ...CORE_ARCHIVE_INSTRUCTION_DEFINITIONS,
          ...CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS,
        },
        streams: {},
      },
      handlers: { queries: {}, instructions: handlers, streams: {} },
    });
  }
  return defineRuntimeModule({
    name: 'core.archive.storage',
    plane: 'core',
    services,
    definitions: {
      queries: {},
      instructions: CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.archive.container.setLocked':
          handlers['core.archive.container.setLocked'],
        'core.archive.container.purge':
          handlers['core.archive.container.purge'],
      },
      streams: {},
    },
  });
}
