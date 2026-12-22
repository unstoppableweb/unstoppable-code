import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { archiveStorageRevision } from '@canopy/core-runtime/node/archive/storage-revision';
import {
  ARCHIVE_STORAGE_GRANT,
  ARCHIVE_GRANTS,
  type ArchiveStorageTarget,
  type CanopyRequestMetadata,
  type CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { ArchivedContainerManifest } from '@canopy/desktop-shared/types';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { readContainedFile } from './path-safety';
import {
  getArchivedContainerDir,
  getArchivedContainerManifestPath,
  isAppManagedChatWorkspace,
} from './paths';

export const DAEMON_ARCHIVE_STORAGE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const owner = new AbortController();
type Connection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
export type ArchivePublicationOperation =
  | 'core.worktree.archive'
  | 'core.worktree.delete'
  | 'core.archive.container.restore';
type Operation =
  | ArchivePublicationOperation
  | keyof typeof CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS
  | 'core.archive.container.update'
  | 'core.archive.container.delete';

function unavailable(idempotencyKey?: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The archive storage service is unavailable.',
    ...(idempotencyKey ? { details: { idempotencyKey } } : {}),
    retry: idempotencyKey
      ? { kind: 'same_idempotency_key' }
      : { kind: 'same_request' },
  });
}

async function connectStorage(
  operation: Operation,
): Promise<Connection['client']> {
  try {
    if (
      !DAEMON_ARCHIVE_STORAGE_PLATFORMS[hostPlatformOperatingSystem()] ||
      getElectronDaemonHealth().isLatched()
    )
      throw unavailable();
    const { authorityId } = await getElectronDaemonFilesContext();
    const { client } = await getElectronDaemonConnections().get(
      {
        authorityId,
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:archive-storage',
        interfaceKind: 'desktop',
        grants: [
          ARCHIVE_STORAGE_GRANT,
          ARCHIVE_GRANTS.write,
          'core.worktree.write',
        ],
      },
      owner.signal,
    );
    if (!client.manifest.has('operations', operation)) throw unavailable();
    return client;
  } catch {
    throw unavailable();
  }
}

// Avoid retiring Git refs or chats when a stale or offline daemon already
// rules out committing the purge. Recheck the lease at dispatch as well.
export async function requireArchivePurgeDaemon(
  operation:
    | 'core.archive.container.delete'
    | 'core.archive.container.purge' = 'core.archive.container.purge',
): Promise<void> {
  await connectStorage(operation);
}

async function send<T>(
  operation: Operation,
  run: (
    client: Connection['client'],
    metadata: { idempotencyKey: string; deadlineAt: string },
  ) => Promise<T>,
): Promise<T> {
  const idempotencyKey = randomUUID();
  const client = await connectStorage(operation);
  try {
    return await run(client, {
      idempotencyKey,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    });
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (
      error instanceof CanopyClientError &&
      error.payload.retry.kind !== 'same_idempotency_key'
    )
      throw new CanopyOperationError(error.payload, error);
    throw unavailable(idempotencyKey);
  }
}

// Called under the workspace mutation lock, before Git/derived cleanup.
// Bind deletion to this exact directory even when an ID is later reused.
export async function prepareArchiveStorageTarget(
  manifest: ArchivedContainerManifest,
): Promise<ArchiveStorageTarget> {
  const {
    projectId: workspaceId,
    id: archiveId,
    createdAt: expectedCreatedAt,
  } = manifest;
  const path = getArchivedContainerDir(workspaceId, archiveId);
  const directory = await lstat(path);
  const raw = await readContainedFile(
    path,
    getArchivedContainerManifestPath(workspaceId, archiveId),
  );
  return {
    workspaceId,
    archiveId,
    expectedCreatedAt,
    appManaged: isAppManagedChatWorkspace(workspaceId),
    expectedRevision: archiveStorageRevision(directory, raw),
  };
}

export async function setArchivedContainerLockedInDaemon(
  target: ArchiveStorageTarget,
  locked: boolean,
): Promise<{ changed: boolean }> {
  // Bot and other app-managed roots retain the storage-only projection.
  // For a project the coordinator already filtered no-ops under its lock.
  if (!target.appManaged) {
    const { workspaceId, archiveId, ...prepared } = target;
    await send('core.archive.container.update', (client, metadata) =>
      client.instruction(
        'core.archive.container.update',
        { workspaceId, archiveId, prepared, locked, _meta: metadata },
        { metadata },
      ),
    );
    return { changed: true };
  }
  return send('core.archive.container.setLocked', (client, metadata) =>
    client.instruction(
      'core.archive.container.setLocked',
      { ...target, locked, _meta: metadata },
      { metadata },
    ),
  );
}

export async function purgeArchivedContainerInDaemon(
  target: ArchiveStorageTarget,
  onlyIfDeleted: boolean,
  operation:
    | 'core.archive.container.delete'
    | 'core.archive.container.purge' = 'core.archive.container.purge',
): Promise<void> {
  if (operation === 'core.archive.container.delete') {
    const { workspaceId, archiveId, ...prepared } = target;
    await send('core.archive.container.delete', (client, metadata) =>
      client.instruction(
        'core.archive.container.delete',
        {
          workspaceId,
          archiveId,
          expectedRevision: 0,
          prepared: { ...prepared, onlyIfDeleted },
          _meta: metadata,
        },
        { metadata },
      ),
    );
    return;
  }
  await send('core.archive.container.purge', (client, metadata) =>
    client.instruction(
      'core.archive.container.purge',
      { ...target, onlyIfDeleted, _meta: metadata },
      { metadata },
    ),
  );
}

// Refuse a stale service before beginning capture or creating a destination.
export async function requireArchivePublicationDaemon(
  operation: ArchivePublicationOperation,
): Promise<void> {
  await connectStorage(operation);
}

export interface ArchivePublication {
  operation: ArchivePublicationOperation;
  workspaceId: string;
  worktreeId?: string;
  publication: NonNullable<CanopyRequestMetadata['archivePublication']>;
}

export async function publishArchiveInDaemon({
  operation,
  workspaceId,
  worktreeId,
  publication,
}: ArchivePublication): Promise<void> {
  try {
    await publish(await connectStorage(operation), {
      operation,
      workspaceId,
      worktreeId,
      publication,
    });
  } catch (error) {
    // Match send(): a lost or refused reply reaches IPC as a typed error.
    if (error instanceof CanopyOperationError) throw error;
    if (
      error instanceof CanopyClientError &&
      error.payload.retry.kind !== 'same_idempotency_key'
    )
      throw new CanopyOperationError(error.payload, error);
    throw unavailable(
      operation === 'core.worktree.archive' ? undefined : publication.stageId,
    );
  }
}

async function publish(
  client: Connection['client'],
  { operation, workspaceId, worktreeId, publication }: ArchivePublication,
): Promise<void> {
  const metadata = {
    archivePublication: publication,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const keyed = { ...metadata, idempotencyKey: publication.stageId };
  if (operation === 'core.archive.container.restore') {
    await client.instruction(
      'core.archive.container.restore',
      {
        destinationScope: { workspaceId },
        archiveId: publication.archiveId,
        conflictPolicy: 'fail',
        expectedRevision: 0,
        _meta: keyed,
      },
      { metadata: keyed },
    );
    return;
  }
  if (!worktreeId) throw unavailable();
  const target = {
    scope: { workspaceId },
    worktreeId,
    expectedCreatedAt: publication.createdAt,
    expectedRevision: 0,
  };
  if (operation === 'core.worktree.archive') {
    await client.instruction(
      'core.worktree.archive',
      {
        ...target,
        archived: true,
      },
      { metadata },
    );
    return;
  }
  await client.instruction(
    'core.worktree.delete',
    {
      ...target,
      _meta: keyed,
    },
    { metadata: keyed },
  );
}
