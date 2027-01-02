import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  APP_ADVISOR_WORKTREE_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import { CanopyOperationError } from '../../runtime/errors';
import { readBoundedContainedUtf8 } from '../panels/panel-layout-target-exists';
import { isErrnoException } from '../type-guards';
import { parseWorkEntryRegistry } from '../work-entries/codec';

const BOT_HOME_ROOT_ID_PREFIX = 'app-managed:bot-home:';

export interface BotTurnRoot {
  readonly id: string;
  readonly path: string;
}

interface BotTurnRootHost {
  readonly dataRoot: string;
  readonly isBotAvailable: (projectId: string) => Promise<boolean>;
}

const NO_HOME_CODES: ReadonlySet<unknown> = new Set([
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
]);

async function botHomeOf(
  dataRoot: string,
  projectId: string,
): Promise<{ readonly folder: string; readonly home: string } | null> {
  try {
    const bots = await realpath(join(dataRoot, 'app-workspaces'));
    const folder = join(bots, projectId);
    const home = join(folder, 'home');
    return (await lstat(home)).isDirectory() && (await realpath(home)) === home
      ? { folder, home }
      : null;
  } catch (error) {
    if (isErrnoException(error) && NO_HOME_CODES.has(error.code)) return null;
    throw error;
  }
}

export async function resolveUnlinkedBotFolder(
  path: string,
): Promise<string | null> {
  try {
    return (await realpath(path)) === path ? path : null;
  } catch (error) {
    if (isErrnoException(error) && NO_HOME_CODES.has(error.code)) return null;
    throw botFolderUnreadable(error);
  }
}

async function hasWorkEntry(
  folder: string,
  worktreeId: string,
): Promise<boolean> {
  const read = await readBoundedContainedUtf8(
    folder,
    join(folder, 'work-entries.json'),
  );
  if (read.status === 'absent') return false;
  if (read.status !== 'ok')
    throw new Error('The Work Entry registry could not be read.');
  return parseWorkEntryRegistry(read.content).entries.some(
    ({ id }) => id === worktreeId,
  );
}

function botFolderUnreadable(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: "This Bot's folder could not be checked. Try again.",
      details: { reason: 'bot_folder_unreadable' },
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

export async function resolveBotTurnRoot(
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  host: BotTurnRootHost,
): Promise<BotTurnRoot | null> {
  const { workspaceId, worktreeId } = scope;
  if (!isBotProjectId(workspaceId)) return null;
  if (worktreeId === APP_ADVISOR_WORKTREE_ID) return null;
  const primary = worktreeId === BOT_PRIMARY_SCOPE_ID;
  try {
    if (
      (primary || isCustomBotProject(workspaceId)) &&
      !(await host.isBotAvailable(workspaceId))
    )
      return null;
    const bot = await botHomeOf(host.dataRoot, workspaceId);
    if (bot === null) return null;
    return primary || (await hasWorkEntry(bot.folder, worktreeId))
      ? { id: `${BOT_HOME_ROOT_ID_PREFIX}${workspaceId}`, path: bot.home }
      : null;
  } catch (error) {
    throw botFolderUnreadable(error);
  }
}
