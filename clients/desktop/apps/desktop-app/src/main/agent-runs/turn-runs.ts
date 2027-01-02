import { realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readFilesystemScope } from '@canopy/core-runtime/node';
import { resolveBotTurnRoot } from '@canopy/core-runtime/node/bots/bot-turn-root';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { getDaemonScopeResolver } from '../canopy-runtime/daemon-scope-resolver';
import { getDataDir } from '../lib/paths';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { isDisconnectedChatRead } from './background-service-refusal';
import {
  isAppManagedRootId,
  resolveAppManagedTurnRoot,
} from './app-managed-turn-root';

export class TurnWorkerUnavailableError extends Error {
  declare readonly cause?: unknown;

  constructor(options?: { cause?: unknown }) {
    super('The chat turn could not start on the local worker.');
    this.name = 'TurnWorkerUnavailableError';
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

const canonical = (path: string): Promise<string | null> =>
  realpath(path).catch(() => null);

async function placeOf(path: string): Promise<string> {
  const found = await canonical(path);
  if (found !== null) return found;
  const parent = dirname(path);
  return parent === path ? path : join(await placeOf(parent), basename(path));
}

export interface WorkerRoot {
  readonly id: string;
  readonly path: string;
  readonly checkout?: 'pending' | 'failed';
}

export async function findWorkerRoot(
  scope: { workspaceId: string; worktreeId: string },
  cwd: string,
  {
    preserveDisconnect = false,
    needsFolder = false,
  }: { preserveDisconnect?: boolean; needsFolder?: boolean } = {},
): Promise<WorkerRoot | null> {
  if (scope.workspaceId === PIPELINE_EDITOR_PROJECT_ID) {
    const root = await resolveAppManagedTurnRoot(scope);
    return root !== null && (await canonical(cwd)) === root.path ? root : null;
  }
  if (isBotProjectId(scope.workspaceId)) {
    const root = await resolveBotTurnRoot(scope, {
      dataRoot: getDataDir(),
      isBotAvailable: async (projectId) =>
        (await import('../bots/bot-services-runtime')).isBotAvailable(
          projectId,
        ),
    });
    return root !== null && (await canonical(cwd)) === root.path ? root : null;
  }
  const ids = resolveWorktreeTargetIds(scope.workspaceId, scope.worktreeId);
  if (!ids) return null;
  const folder = await canonical(cwd);
  if (folder === null && needsFolder) return null;
  const wanted = folder ?? (await placeOf(cwd));
  const rootsScope = { workspaceId: ids.projectId, worktreeId: ids.worktreeId };
  try {
    const catalog = await readFilesystemScope(
      rootsScope,
      await (
        await getDaemonScopeResolver()
      )(rootsScope, 'roots'),
      'roots',
    );
    for (const root of catalog.roots) {
      if (root.kind === 'attachments' || isAppManagedRootId(root.id)) continue;
      if ((await placeOf(root.absolutePath)) !== wanted) continue;
      const found = { id: root.id, path: root.absolutePath };
      if (!needsFolder && catalog.checkout !== 'ready')
        return { ...found, checkout: catalog.checkout };
      return folder === null ? null : found;
    }
  } catch (error) {
    if (preserveDisconnect && isDisconnectedChatRead(error)) throw error;
    return null;
  }
  return null;
}
