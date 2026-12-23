import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  assertDaemonStorageWriteAllowed,
  assertStorageWriteAllowed,
  type StorageOwnershipRow,
} from '../../../storage';
import { isWorkspaceId } from '../../identifiers';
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

/**
 * The row gate for a location under the staging parent: import staging needs
 * the daemon's own row, and split recovery admits the daemon as a co-writer
 * beside Electron main (CAN-9908), as the scope module's own check does.
 * Every writer calls it before it confines or touches a staging directory.
 */
export function assertChatStagingWriter(
  ownership: readonly StorageOwnershipRow[],
  namespace: 'chat_import_staging' | 'split_recovery' = 'chat_import_staging',
): void {
  if (namespace === 'split_recovery')
    assertDaemonStorageWriteAllowed('split_recovery', ownership);
  else assertStorageWriteAllowed('chat_import_staging', 'daemon', ownership);
}

/**
 * Makes the chat import staging parent (`workspaces/<projectId>` under the
 * data root) one real directory at a time, and refuses before any staging
 * directory is made if a part of it is a link or not a directory, or if it
 * resolves outside the data root. A scope's own confinement checks that
 * scope's storage root, which for an app-managed scope (`app-workspaces`) is
 * not this parent (CAN-9909 S4-I). It checks paths only: its callers gate
 * the row first with `assertChatStagingWriter`, so the compiled rows, which
 * keep the chat rows with Electron main (CAN-6995 Path 2), refuse a daemon
 * write before this runs.
 */
export async function confineDaemonChatStagingParent(
  dataRoot: string,
  projectId: string,
  mode: 'create' | 'existing' = 'create',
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
        // Not recursive: each part is made, then checked, on its own.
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

/** A capture owns its fresh directory until it succeeds. Only an applied
 * import consumes an existing one. Never accept a path from the caller. */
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
  return {
    resolve: rootFor,
    async create(projectId) {
      assertChatStagingWriter(ownership);
      await confineDaemonChatStagingParent(dataRoot, projectId);
      const stagingId = randomUUID();
      const root = rootFor(projectId, stagingId);
      // A collision must never grant cleanup rights to an existing directory.
      await mkdir(root, { mode: 0o700 });
      const identity = await lstat(root, { bigint: true });
      if (!identity.isDirectory()) throw new Error('Staging directory changed');
      return { root, stagingId, identity };
    },
    async discard(projectId, stagingId, identity) {
      assertChatStagingWriter(ownership);
      const root = rootFor(projectId, stagingId);
      // A failed cleanup must not mask a failed capture or undo an import.
      try {
        const confine = (): Promise<string> =>
          confineDaemonChatStagingParent(dataRoot, projectId, 'existing');
        const matches = (entry: BigIntStats): boolean =>
          entry.isDirectory() &&
          entry.dev === identity.dev &&
          entry.ino === identity.ino &&
          entry.birthtimeNs === identity.birthtimeNs;
        const parent = await confine();
        if (!matches(await lstat(root, { bigint: true }))) return;
        // Detach into a private directory whose leading dot after the prefix
        // cannot be named by a staging id. A concurrent replacement of the
        // public name must never become the target of recursive removal.
        const holder = await mkdtemp(join(parent, 'chat-import-.discard-'));
        const detached = join(holder, 'entry');
        try {
          await rename(root, detached);
          await confine();
          // A swap before rename leaves the unexpected entry intact. Never
          // restore it over a potentially new capture at the original name.
          if (!matches(await lstat(detached, { bigint: true }))) return;
          await rm(detached, { recursive: true, force: true });
        } finally {
          // Non-recursive only, including after a failed identity check.
          await rmdir(holder);
        }
      } catch {
        // Leave an absent or no-longer-confined location alone.
      }
    },
  };
}
