import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  BotToolCheckParamsSchema,
  type BotToolCheckParams,
  type BotToolCheckResult,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DaemonClaudeHostTurn } from './agent-claude-host-ports';

export const DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE =
  'This Bot chat cannot use tools on the daemon agent host.';

export type DaemonBotToolCheck = (
  params: BotToolCheckParams,
  signal: AbortSignal,
) => Promise<BotToolCheckResult>;

// A bound question is still the only tool served by the daemon's Canopy
// route. A Bot mode allow does not replace the ordinary approval broker.
export function bindClaudeBotTools(
  scope: WorkerAgentTurnScope,
  check: DaemonBotToolCheck | undefined,
  signal: AbortSignal,
  active: () => boolean,
  question: () => string | undefined,
): DaemonClaudeHostTurn['botModeToolRefusal'] {
  return async (chat, toolName, toolInput) => {
    const deny = DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE;
    try {
      if (signal.aborted || !active()) return deny;
      if (question() === toolName) return null;
      if (
        !check ||
        !isBotProjectId(scope.workspaceId) ||
        chat.projectId !== scope.workspaceId ||
        chat.worktreeId !== scope.worktreeId ||
        chat.chatId !== scope.chatId
      )
        return deny;
      const params = BotToolCheckParamsSchema.parse({
        chat: {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
        },
        toolName,
        toolInput,
        toolUseId: chat.toolUseId || null,
      });
      const result = await check(params, signal);
      if (signal.aborted || !active()) return deny;
      return result.refusal === null ? null : result.refusal || deny;
    } catch {
      return deny;
    }
  };
}
