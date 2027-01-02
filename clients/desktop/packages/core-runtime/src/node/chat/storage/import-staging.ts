import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  assertDaemonStorageWriteAllowed,
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../../storage';
import { isWorkspaceId } from '../../identifiers';
import { confinedFsAt } from './confined-fs';
import { CoreChatStorageLocationSchema } from '@canopy/protocol/canopy-core';

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

export async function confineDaemonChatStagingParent(
  dataRoot: string,
  projectId: string,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  mode: 'create' | 'existing' = 'create',
  namespace: 'chat_import_staging' | 'split_recovery' = 'chat_import_staging',
): Promise<string> {
  const unconfined = (cause?: unknown): CanopyOperationError =>
    new CanopyOperationError(
      {
        kind: 'failed_precondition',
        message: 'The staging location is not confined to the data root.',
        details: { reason: 'staging_unconfined' },
        retry: { kind: 'never' },
      },
      cause,
    );
  if (namespace === 'split_recovery')
    assertDaemonStorageWriteAllowed('split_recovery', ownership);
  else assertStorageWriteAllowed('chat_import_staging', 'daemon', ownership);
  if (!isWorkspaceId(projectId)) throw unconfined();
  const root = resolve(dataRoot);
  let parent = root;
  for (const part of ['workspaces', projectId]) {
    parent = join(parent, part);
    let stats: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      stats = await lstat(parent);
    } catch (error) {
      if (Reflect.get(Object(error), 'code') !== 'ENOENT')
        throw unconfined(error);
    }
    if (stats === undefined) {
      if (mode === 'existing') throw unconfined();
      try {
        await mkdir(parent);
      } catch (error) {
        if (Reflect.get(Object(error), 'code') !== 'EEXIST')
          throw unconfined(error);
      }
      stats = await lstat(parent);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) throw unconfined();
  }
  const [realParent, realData] = await Promise.all([
    realpath(parent),
    realpath(root),
  ]);
  if (!isInside(realData, realParent)) throw unconfined();
  return parent;
}

export function chatImportStaging(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[],
): {
  create(
    projectId: string,
  ): Promise<{ root: string; stagingId: string; identity: BigIntStats }>;
  resolve(projectId: string, stagingId: string): string;
  discard(
    projectId: string,
    stagingId: string,
    identity: BigIntStats,
  ): Promise<void>;
} {
  const rootFor = (projectId: string, stagingId: string): string => {
    CoreChatStorageLocationSchema.parse({
      kind: 'staging',
      projectId,
      stagingId,
    });
    return join(
      resolve(dataRoot),
      'workspaces',
      projectId,
      `chat-import-${stagingId}`,
    );
  };
  const files = confinedFsAt(resolve(dataRoot));
  return {
    resolve: rootFor,
    async create(projectId) {
      await confineDaemonChatStagingParent(dataRoot, projectId, ownership);
      const stagingId = randomUUID();
      const root = rootFor(projectId, stagingId);
      await files.mkdir(root, { mode: 0o700 });
      const identity = await files.lstat(root, { bigint: true });
      if (!identity.isDirectory()) throw new Error('Staging directory changed');
      return { root, stagingId, identity };
    },
    async discard(projectId, stagingId, identity) {
      assertStorageWriteAllowed('chat_import_staging', 'daemon', ownership);
      const root = rootFor(projectId, stagingId);
      try {
        const confine = (): Promise<string> =>
          confineDaemonChatStagingParent(
            dataRoot,
            projectId,
            ownership,
            'existing',
          );
        const matches = (entry: BigIntStats): boolean =>
          entry.isDirectory() &&
          entry.dev === identity.dev &&
          entry.ino === identity.ino &&
          entry.birthtimeNs === identity.birthtimeNs;
        const parent = await confine();
        if (!matches(await files.lstat(root, { bigint: true }))) return;
        const holder = await files.mkdtemp(
          join(parent, 'chat-import-.discard-'),
        );
        const detached = join(holder, 'entry');
        try {
          await files.rename(root, detached);
          await confine();
          if (!matches(await files.lstat(detached, { bigint: true }))) return;
          await files.rm(detached, { recursive: true, force: true });
        } finally {
          await files.rmdir(holder);
        }
      } catch {}
    },
  };
}
