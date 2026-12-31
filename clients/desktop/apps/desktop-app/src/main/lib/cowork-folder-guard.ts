import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  assertExternalCoworkRoot,
  filesystemErrorCode,
  prepareExternalCoworkDirectory,
} from '@canopy/core-runtime/node/workspace/cowork-folder';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { getWorkspaceHomeDir, getWorkspacesRootDir } from './paths';
import { validateId } from './validation';
import {
  getCoworkRootDecision,
  getWorkspaceExternalPath,
  getWorkspaceType,
  hasCompleteWorkspaceRegistryIndex,
  listRegisteredWorkspaceIds,
  useWorkspaceRegistryRoot,
} from './workspace-registry';

export { CoworkFolderMissingError } from '@canopy/core-runtime/node/workspace/cowork-folder';

export function coworkSettingsUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "This project's settings couldn't be read. Reload the project and try again.",
    retry: { kind: 'same_request' },
  });
}

function requireCoworkRoot(workspaceId: string): string | null {
  useWorkspaceRegistryRoot(getWorkspacesRootDir());
  const type = getWorkspaceType(workspaceId);
  if (
    type !== 'cowork' &&
    (type !== null || hasCompleteWorkspaceRegistryIndex())
  )
    throw new Error('Chat project not found');
  const root = getCoworkRootDecision(workspaceId);
  if (root === undefined) throw coworkSettingsUnavailable();
  return root;
}

export async function assertCoworkWorkspaceRootPresent(
  projectId: string,
  assertRoot = assertExternalCoworkRoot,
): Promise<void> {
  validateId(projectId, 'projectId');
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  const root = requireCoworkRoot(workspaceId);
  if (root !== null) await assertRoot(workspaceId, root);
}

export async function loadCoworkWorkspaceRoot(
  workspaceId: string,
): Promise<'known' | 'not_cowork' | 'unreadable'> {
  useWorkspaceRegistryRoot(getWorkspacesRootDir());
  const known = (): 'known' | 'not_cowork' | undefined => {
    const type = getWorkspaceType(workspaceId);
    if (type !== null && type !== 'cowork') return 'not_cowork';
    return getCoworkRootDecision(workspaceId) === undefined
      ? undefined
      : 'known';
  };
  const before = known();
  if (before) return before;
  const { readAllSidebarItemsSnapshot } = await import('./sidebar-items');
  const index = await readAllSidebarItemsSnapshot({
    persistRemovalCleanup: false,
  }).then(
    ({ indexAuthority }) => indexAuthority,
    () => 'unreadable' as const,
  );
  return (
    known() ??
    (getWorkspaceType(workspaceId) === null &&
    (index === 'ok' || index === 'absent')
      ? 'not_cowork'
      : 'unreadable')
  );
}

function containedPath(root: string, destination: string): string | null {
  const suffix = relative(root, destination);
  return isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)
    ? null
    : suffix;
}

function assertDecidedManagedHome(destination: string): void {
  const workspacesRoot = getWorkspacesRootDir();
  useWorkspaceRegistryRoot(workspacesRoot);
  const [directoryId] =
    containedPath(workspacesRoot, destination)?.split(sep) ?? [];
  if (!directoryId) return;
  const workspaceId =
    hostOperatingSystem() === 'win32' ? directoryId.toLowerCase() : directoryId;
  if (containedPath(getWorkspaceHomeDir(workspaceId), destination) === null)
    return;
  const root = requireCoworkRoot(workspaceId);
  if (root !== null && containedPath(root, destination) === null)
    throw coworkSettingsUnavailable();
}

export async function ensureWorkspaceWriteDirectory(
  directory: string,
  mode?: number,
): Promise<void> {
  const destination = resolve(directory);
  assertDecidedManagedHome(destination);
  for (const workspaceId of listRegisteredWorkspaceIds().sort(
    (left, right) =>
      (getWorkspaceExternalPath(right)?.length ?? 0) -
      (getWorkspaceExternalPath(left)?.length ?? 0),
  )) {
    if (getWorkspaceType(workspaceId) !== 'cowork') continue;
    const root = getWorkspaceExternalPath(workspaceId);
    if (root === null) continue;
    if (containedPath(root, destination) !== null) {
      await prepareExternalCoworkDirectory(
        workspaceId,
        root,
        destination,
        mode,
      );
      return;
    }
  }
  await mkdir(destination, { recursive: true, mode });
}

export async function withCoworkWrite<T>(
  projectId: string,
  write: () => Promise<T>,
): Promise<T> {
  await assertCoworkWorkspaceRootPresent(projectId);
  try {
    return await write();
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(String(filesystemErrorCode(error))))
      throw error;
    await assertCoworkWorkspaceRootPresent(projectId);
    throw error;
  }
}

export async function withWorkspaceDirectoryWrite<T>(
  directory: string,
  write: () => Promise<T>,
): Promise<T> {
  await ensureWorkspaceWriteDirectory(directory);
  try {
    return await write();
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(String(filesystemErrorCode(error))))
      throw error;
    const destination = resolve(directory);
    assertDecidedManagedHome(destination);
    for (const workspaceId of listRegisteredWorkspaceIds().sort(
      (left, right) =>
        (getWorkspaceExternalPath(right)?.length ?? 0) -
        (getWorkspaceExternalPath(left)?.length ?? 0),
    )) {
      if (getWorkspaceType(workspaceId) !== 'cowork') continue;
      const root = getWorkspaceExternalPath(workspaceId);
      if (root === null) continue;
      if (containedPath(root, destination) !== null)
        await assertCoworkWorkspaceRootPresent(workspaceId);
    }
    throw error;
  }
}

export async function assertCoworkChatRootPresent(
  projectId: string,
  worktreeId: string,
  assertRoot = assertExternalCoworkRoot,
): Promise<void> {
  useWorkspaceRegistryRoot(getWorkspacesRootDir());
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    await assertCoworkWorkspaceRootPresent(worktreeId, assertRoot);
    return;
  }
  if (isBotProjectId(projectId)) return;
  if (
    getWorkspaceType(projectId) === null &&
    !hasCompleteWorkspaceRegistryIndex()
  ) {
    const { readWorkspaceIndexEntriesWithAuthority } =
      await import('./sidebar-items');
    const { entries, authority } =
      await readWorkspaceIndexEntriesWithAuthority();
    const indexed = entries.find(({ id }) => id === projectId);
    if (
      indexed?.type === 'cowork' &&
      getCoworkRootDecision(projectId) === undefined
    )
      throw coworkSettingsUnavailable();
    if (!indexed && authority !== 'ok' && authority !== 'absent')
      throw coworkSettingsUnavailable();
  }
  if (getWorkspaceType(projectId) === 'cowork')
    await assertCoworkWorkspaceRootPresent(projectId, assertRoot);
}
