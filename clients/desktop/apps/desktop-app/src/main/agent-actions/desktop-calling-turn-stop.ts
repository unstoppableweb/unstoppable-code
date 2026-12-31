import type { AgentActionCall } from '@canopy/agent-actions';
import type { ChatCancelRequest } from '@canopy/desktop-shared/types';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { stopChatTurnExactly } from '../canopy-runtime/chat-turn-stop';
import { logMainProcessWarn } from '../lib/main-process-logging';

async function stopHostedTurn(
  chat: ChatCancelRequest,
  turnId: string,
): Promise<void> {
  if ((await stopChatTurnExactly(chat, turnId)) === null)
    throw new Error('The calling turn was not running, so nothing stopped.');
}

export function createCallingTurnStopper(
  failureMessage: string,
): (call: AgentActionCall<CanopyInjectedToolRuntime>) => Promise<void> {
  return async (call) => {
    const scope = call.scope;
    if (!scope || !call.turnKey?.startsWith(`${scope.chatId}:`)) {
      logMainProcessWarn(
        failureMessage,
        new Error('The calling turn is unknown, so nothing stopped.'),
      );
      return;
    }
    const chat = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    };
    const turnId = call.turnKey.slice(scope.chatId.length + 1);
    const { getClaudeTerminalSessionService } =
      await import('../integration/claude-terminal-session-service');
    const terminalTurns = getClaudeTerminalSessionService();
    const stop =
      terminalTurns.runningTurnUserMessageId(
        chat.projectId,
        chat.worktreeId,
        chat.chatId,
      ) === turnId
        ? terminalTurns.interruptTurn({ ...chat, userMessageId: turnId })
        : stopHostedTurn(chat, turnId);
    await stop.catch((error: unknown) =>
      logMainProcessWarn(failureMessage, error),
    );
  };
}
