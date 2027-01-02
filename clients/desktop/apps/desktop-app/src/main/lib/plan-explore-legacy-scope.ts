import type { Stats } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { daemonMayAccessDataRootLegacyPath } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { PLAN_EXPLORE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { ChatStorageV2 } from './chat-storage-v2';
import { getDataDir } from './paths';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
} from './resolve-worktree';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

const PLAN_EXPLORE_LEGACY_UNSAFE_REASON = 'plan_explore_legacy_unsafe';

function unsafeLegacyScopeError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "This plan's older explore chat has a file that can't be read or is not in its own folder, so nothing was deleted.",
    details: { reason: PLAN_EXPLORE_LEGACY_UNSAFE_REASON },
    retry: { kind: 'never' },
  });
}

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

const samePath = (a: string, b: string): boolean => relative(a, b) === '';

async function isOwnFile(
  dataRoot: string,
  realRoot: string,
  path: string,
  stat: Stats,
): Promise<boolean> {
  if (!stat.isFile()) return false;
  const folder = relative(dataRoot, dirname(path));
  if (folder.startsWith('..') || isAbsolute(folder)) return false;
  return samePath(await realpath(dirname(path)), resolve(realRoot, folder));
}

async function readThrough(path: string): Promise<void> {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    let read: number;
    do {
      ({ bytesRead: read } = await file.read(buffer, 0, buffer.length, null));
    } while (read > 0);
  } finally {
    await file.close();
  }
}

export async function legacyPlanExploreScopeFiles(
  scope: ScopeKey,
): Promise<readonly string[] | null> {
  if (scope.projectId !== PLAN_EXPLORE_CHAT_PROJECT_ID) return null;
  const dataRoot = getDataDir();
  let paths: { tabs: string; archives: string; journal: string };
  try {
    paths = {
      tabs: resolveChatTabsFilePath(scope.projectId, scope.worktreeId),
      archives: resolveChatArchivesFilePath(scope.projectId, scope.worktreeId),
      journal: resolveChatJournalFilePath(scope.projectId, scope.worktreeId),
    };
  } catch {
    return null;
  }
  if (!daemonMayAccessDataRootLegacyPath(dataRoot, paths.tabs, 'delete'))
    return null;
  const store = ChatStorageV2.fromLegacyPaths(paths);
  let realRoot: string;
  try {
    realRoot = await realpath(dataRoot);
  } catch (error) {
    if (isMissing(error)) return [];
    throw unsafeLegacyScopeError();
  }
  const files: string[] = [];
  try {
    for (const path of [store.manifestPath, store.directory])
      if (await lstatOrUndefined(path)) return null;
    for (const path of [
      `${paths.journal}.bak`,
      `${paths.archives}.bak`,
      `${paths.tabs}.bak`,
      paths.journal,
      paths.archives,
      paths.tabs,
    ]) {
      const stat = await lstatOrUndefined(path);
      if (!stat) continue;
      if (!(await isOwnFile(dataRoot, realRoot, path, stat)))
        throw unsafeLegacyScopeError();
      await readThrough(path);
      files.push(path);
    }
  } catch {
    throw unsafeLegacyScopeError();
  }
  return files;
}

export async function deleteLegacyPlanExploreScope(
  scope: ScopeKey,
): Promise<boolean> {
  const files = await legacyPlanExploreScopeFiles(scope);
  if (files === null) return false;
  if (!files.length) return true;
  const dataRoot = getDataDir();
  const realRoot = await realpath(dataRoot);
  for (const path of files) {
    const stat = await lstatOrUndefined(path);
    if (!stat) continue;
    let own = false;
    try {
      own = await isOwnFile(dataRoot, realRoot, path, stat);
    } catch {}
    if (!own) throw unsafeLegacyScopeError();
    try {
      await unlink(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return true;
}
