import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isCustomBotProject } from '@canopy/protocol/chat-targets';
import { getAppWorkspacesRootDir } from '../lib/paths';
import type { BotArchivedEntryRestore } from './deletion';

export { isCustomBotProject };

export async function guardBotEntry(
  projectId: string,
  targets: readonly string[] = [],
): Promise<void> {
  if (!isCustomBotProject(projectId)) return;
  const { guardCustomBotProjectEntry } = await import('./bot-home');
  await guardCustomBotProjectEntry(projectId, targets);
}

export async function guardBotEntryPaths(
  projectId: string,
  paths: readonly string[],
): Promise<void> {
  if (!isCustomBotProject(projectId)) return;
  const { guardBotOwnedPath, guardCustomBotProjectEntry } =
    await import('./bot-home');
  await guardCustomBotProjectEntry(projectId);
  for (const path of paths) await guardBotOwnedPath(path, projectId);
}

export async function restoreArchivedEntryWithBot<Entry, Result>(
  projectId: string,
  entry: BotArchivedEntryRestore<Entry, Result>,
): Promise<Result> {
  if (!isCustomBotProject(projectId)) return entry.restore(await entry.read());
  const { getBotDeletionService } = await import('./deletion-host');
  return getBotDeletionService().restoreForEntry(projectId, entry);
}

export async function guardBotArchiveCapturePaths(
  projectId: string,
  paths: readonly string[],
): Promise<void> {
  if (!isCustomBotProject(projectId)) return;
  const { guardCustomBotArchiveCapture } = await import('./bot-home');
  await guardCustomBotArchiveCapture(projectId, paths);
}

export async function guardStoredBotPath(path: string): Promise<string> {
  const { guardBotOwnedPath } = await import('./bot-home');
  return guardBotOwnedPath(path);
}

export async function guardBotStorage(
  projectId: string,
  targets: readonly string[],
): Promise<void> {
  if (!isCustomBotProject(projectId)) return;
  const { guardCustomBotStorage } = await import('./bot-home');
  await guardCustomBotStorage(projectId, targets);
}

export async function guardBotStorageFile(path: string): Promise<void> {
  const fromRoot = relative(getAppWorkspacesRootDir(), resolve(path));
  if (fromRoot === '' || fromRoot.startsWith('..') || isAbsolute(fromRoot))
    return;
  const [projectId] = fromRoot.split(sep);
  if (projectId === undefined || !isCustomBotProject(projectId)) return;
  await guardBotStorage(projectId, [path]);
}
