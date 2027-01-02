import {
  agentSessionRuntime,
  hasActiveChatTurns,
  hasActiveChatTurnsForWorktree,
  hasAgentSessionRuntime,
} from '@canopy/core-runtime/node/agent/session';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  hasAnyDaemonChatTurn,
  hasDaemonChatActivity,
  hasDaemonChatTurnInProject,
  type ChatWorkScope,
} from './daemon-chat-work';
import { registerChatsWorkingPort } from './chats-working-port';

const inApp = (works: () => boolean): boolean =>
  hasAgentSessionRuntime() && works();

async function inCoreDaemon(
  works: Promise<boolean>,
  waitMs?: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await (waitMs === undefined
      ? works
      : Promise.race([
          works,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(new Error('The background service answered too late.')),
              waitMs,
            );
          }),
        ]));
  } catch (error) {
    logMainProcessWarn(
      '[chats-working] The background service could not say whether a chat works, so one counts as working.',
      error,
    );
    return true;
  } finally {
    clearTimeout(timer);
  }
}

export const anyChatWorks = async (): Promise<boolean> =>
  inApp(hasActiveChatTurns) || inCoreDaemon(hasAnyDaemonChatTurn(false));

export const worktreeChatsWork = async (
  scope: ChatWorkScope,
  waitMs?: number,
): Promise<boolean> =>
  inApp(() =>
    hasActiveChatTurnsForWorktree(scope.projectId, scope.worktreeId),
  ) || inCoreDaemon(hasDaemonChatActivity(scope), waitMs);

export const projectChatsWork = async (
  projectId: string,
  waitMs?: number,
): Promise<boolean> =>
  inApp(() => agentSessionRuntime().hasActiveChatTurnsForProject(projectId)) ||
  inCoreDaemon(hasDaemonChatTurnInProject(projectId), waitMs);

registerChatsWorkingPort({ anyChatWorks, worktreeChatsWork });
