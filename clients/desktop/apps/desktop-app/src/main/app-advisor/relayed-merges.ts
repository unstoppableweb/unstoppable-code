import type { BrowserWindow } from 'electron';
import type { AppAdvisorRendererToolRequest } from '@canopy/desktop-shared/types';
import type { MergePrRequest } from '@canopy/desktop-shared/types/github';
import {
  BOT_MODE_ORIGINS_FLOOR,
  NO_BOT_MODE_ORIGINS,
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import type { TurnOriginsChat } from '../bots/bot-mode-origins';

interface RelayedMerge {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly senderId: number;
  readonly askedBy: Promise<StoredBotModeOrigins | undefined>;
  readonly end: () => void;
}

const relayed = new Map<string, RelayedMerge>();

async function readAskedBy(
  chat: TurnOriginsChat,
): Promise<StoredBotModeOrigins | undefined> {
  const { isBotModesEnabled } = await import('../bots/bot-modes-rollout');
  if (!isBotModesEnabled()) return undefined;
  const { startedWorkBotModeOrigins } =
    await import('../bots/bot-mode-origins');
  return startedWorkBotModeOrigins(chat);
}

export function noteRelayedMerge(
  key: string,
  request: AppAdvisorRendererToolRequest,
  window: BrowserWindow,
  read: typeof readAskedBy = readAskedBy,
): void {
  if (
    request.kind !== 'dispatch_action' ||
    request.action.type !== 'worktree.run_git_action' ||
    request.action.action !== 'merge-pr' ||
    window.isDestroyed()
  )
    return;
  relayed.get(key)?.end();
  const { projectId, worktreeId } = request.action;
  const { originProjectId, originWorktreeId, originChatTabId } = request;
  const { webContents } = window;
  const end = (): void => {
    if (relayed.get(key)?.end === end) relayed.delete(key);
    webContents.removeListener('did-navigate', end);
    webContents.removeListener('render-process-gone', end);
    webContents.removeListener('destroyed', end);
  };
  webContents.once('did-navigate', end);
  webContents.once('render-process-gone', end);
  webContents.once('destroyed', end);
  relayed.set(key, {
    projectId,
    worktreeId,
    senderId: webContents.id,
    askedBy:
      originProjectId === undefined || originChatTabId === undefined
        ? Promise.resolve(BOT_MODE_ORIGINS_FLOOR)
        : read({
            projectId: originProjectId,
            worktreeId: originWorktreeId,
            chatId: originChatTabId,
          }).catch(() => BOT_MODE_ORIGINS_FLOOR),
    end,
  });
}

export function endRelayedMerge(key: string, senderId?: number): void {
  const merge = relayed.get(key);
  if (merge && (senderId === undefined || senderId === merge.senderId))
    merge.end();
}

export async function mergeStartedBy(
  request: Pick<
    MergePrRequest,
    'projectId' | 'worktreeId' | 'source' | 'activateChat'
  >,
  fromThisComputer: boolean,
): Promise<StoredBotModeOrigins | undefined> {
  const open = [...relayed.values()].filter(
    (merge) =>
      merge.projectId === request.projectId &&
      merge.worktreeId === request.worktreeId,
  );
  if (open.length === 0)
    return !fromThisComputer ||
      request.source === 'chat' ||
      request.activateChat === false
      ? undefined
      : NO_BOT_MODE_ORIGINS;
  const askedBy = await Promise.all(open.map((merge) => merge.askedBy));
  return askedBy.includes(undefined)
    ? undefined
    : unionStoredBotModeOrigins(...askedBy);
}
