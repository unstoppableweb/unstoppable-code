import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { archiveStorageRevision } from '@canopy/core-runtime/node/archive/storage-revision';
import {
  isValidId,
  isWindowsDeviceName,
} from '@canopy/core-runtime/node/identifiers';
import type { ArchiveStorageTarget } from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  isArchivedContainerManifest,
  type ArchivedManifest,
} from './archive-reads-source';

type ArchiveRootScope = Pick<
  ArchiveStorageTarget,
  'workspaceId' | 'appManaged'
>;

export function changed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'core.archive.revisionConflict',
    message: 'The prepared archive changed.',
    retry: { kind: 'after_refresh', resource: 'core.archive.container.list' },
  });
}

function rootSegment(
  { workspaceId, appManaged }: ArchiveRootScope,
  ids: readonly string[],
): string {
  const fixed =
    isBotProjectId(workspaceId) ||
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID;
  const legacy =
    workspaceId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    workspaceId === CODE_REVIEW_CHAT_PROJECT_ID ||
    workspaceId === PIPELINE_EDITOR_PROJECT_ID;
  if (
    !ids.every((id) => isValidId(id) && !isWindowsDeviceName(id)) ||
    (!legacy && appManaged !== fixed)
  ) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Invalid archive target.',
      retry: { kind: 'never' },
    });
  }
  return appManaged ? 'app-workspaces' : 'workspaces';
}

interface ResolvedArchiveRoot {
  readonly root: string;
  readonly archiveRootIdentity: Stats;
}

export interface ResolvedTarget extends ResolvedArchiveRoot {
  readonly directory: string;
  readonly containerIdentity: Stats;
  readonly path: string;
  readonly manifest: ArchivedManifest;
}

async function requireRealDirectory(path: string): Promise<Stats> {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (await realpath(path)) !== path
  )
    throw changed();
  return stat;
}

export async function resolveArchiveRoot(
  dataRoot: string,
  scope: ArchiveRootScope,
  ids: readonly string[] = [scope.workspaceId],
): Promise<ResolvedArchiveRoot> {
  const parent = join(dataRoot, rootSegment(scope, ids));
  const workspace = join(parent, scope.workspaceId);
  const root = join(workspace, 'archived-containers');
  await requireRealDirectory(parent);
  await requireRealDirectory(workspace);
  return { root, archiveRootIdentity: await requireRealDirectory(root) };
}

export async function resolveTarget(
  dataRoot: string,
  target: ArchiveStorageTarget,
  filename = 'container.json',
): Promise<ResolvedTarget> {
  const { workspaceId, archiveId } = target;
  const { root, archiveRootIdentity } = await resolveArchiveRoot(
    dataRoot,
    target,
    [workspaceId, archiveId],
  );
  const directory = join(root, archiveId);
  const containerIdentity = await requireRealDirectory(directory);
  const path = join(directory, filename);
  const file = await lstat(path);
  if (!file.isFile() || file.isSymbolicLink()) throw changed();
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== file.dev ||
      opened.ino !== file.ino ||
      opened.birthtimeMs !== file.birthtimeMs
    )
      throw changed();
    const raw = await handle.readFile('utf8');
    if (
      archiveStorageRevision(containerIdentity, raw) !== target.expectedRevision
    )
      throw changed();
    const manifest: unknown = JSON.parse(raw);
    if (
      !isArchivedContainerManifest(manifest) ||
      manifest.id !== archiveId ||
      manifest.projectId !== workspaceId ||
      manifest.createdAt !== target.expectedCreatedAt
    )
      throw changed();
    return {
      root,
      archiveRootIdentity,
      directory,
      containerIdentity,
      path,
      manifest,
    };
  } finally {
    await handle.close();
  }
}
