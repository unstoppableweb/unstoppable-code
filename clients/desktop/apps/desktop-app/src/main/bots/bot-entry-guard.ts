import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { getAppWorkspacesRootDir } from '../lib/paths';

/**
 * The Bot-folder entry guards (BOTS-49). Every entry that reads, runs a
 * process in, writes into or copies out of a project's folder calls one of
 * these before its effect. Only a custom Bot (`bot--<ulid>`) is checked;
 * every other project, and the default Bot, returns at once without loading
 * the Bot home module, so their paths stay as they were.
 */

/** Whether `projectId` is a user-defined Bot (not the default Bot). */
export function isCustomBotProject(projectId: string): boolean {
  return projectId !== APP_ADVISOR_PROJECT_ID && isBotProjectId(projectId);
}

/**
 * For a custom Bot project: the Bot is active with the `bots` experiment on,
 * its folder and home are link-free, and each of `targets` stays in its
 * folder without passing through a link.
 */
export async function guardBotEntry(
  projectId: string,
  targets: readonly string[] = [],
): Promise<void> {
  if (!isCustomBotProject(projectId)) return;
  // Lazy: the Bot home module loads the registry and the Labs gate.
  const { guardCustomBotProjectEntry } = await import('./bot-home');
  await guardCustomBotProjectEntry(projectId, targets);
}

/**
 * For a custom Bot project: {@link guardBotEntry} without targets, then
 * each path as a stored path: a path in this Bot's folder gets its
 * containment, another Bot's folder is refused, a path outside every Bot
 * folder (for example the
 * tracked plans file) is unchanged, and a path that reaches a Bot folder
 * through a link is refused.
 */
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

/**
 * For a stored or unscoped path with no project (a stored pipeline cwd, a
 * bare file read): see `guardBotOwnedPath`. Returns the path to use.
 */
export async function guardStoredBotPath(path: string): Promise<string> {
  const { guardBotOwnedPath } = await import('./bot-home');
  return guardBotOwnedPath(path);
}

/**
 * For a custom Bot project's own app storage under its folder (CAN-7448:
 * chat state, the Work Entry registry, approvals, per-entry data): the Bot
 * exists with the `bots` experiment on (an archived Bot passes), its folder
 * and home are link-free, and each of `targets` stays in its folder without
 * passing through a link. Every other project returns at once.
 */
export async function guardBotStorage(
  projectId: string,
  targets: readonly string[],
): Promise<void> {
  if (!isCustomBotProject(projectId)) return;
  const { guardCustomBotStorage } = await import('./bot-home');
  await guardCustomBotStorage(projectId, targets);
}

/**
 * {@link guardBotStorage} for a storage file named by its path: a path in a
 * custom Bot's folder under the app workspaces root is guarded for that Bot;
 * any other path returns at once.
 */
export async function guardBotStorageFile(path: string): Promise<void> {
  const fromRoot = relative(getAppWorkspacesRootDir(), resolve(path));
  if (fromRoot === '' || fromRoot.startsWith('..') || isAbsolute(fromRoot))
    return;
  const [projectId] = fromRoot.split(sep);
  if (projectId === undefined || !isCustomBotProject(projectId)) return;
  await guardBotStorage(projectId, [path]);
}
