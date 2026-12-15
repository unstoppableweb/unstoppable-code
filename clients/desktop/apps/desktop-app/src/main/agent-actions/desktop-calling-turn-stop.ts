import type { AgentActionCall } from '@canopy/agent-actions';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { ClaudeTerminalSessionService } from '../integration/claude-terminal-session-service';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { agentActionCaller } from './desktop-environment-port';

export type TerminalTurns = Pick<
  ClaudeTerminalSessionService,
  'runningTurnUserMessageId' | 'interruptTurn'
>;

export interface CallingTurnStopDeps {
  runtime: () => DesktopCanopyDispatcher;
  terminal?: () => TerminalTurns | Promise<TerminalTurns>;
}

/**
 * The Stop an approval card's Deny and stop runs: it ends the calling turn,
 * and only it, as the exact-turn Stop (CAN-5485) never ends a newer one. The
 * surface names the call's turn as `<chatId>:<userMessageId>`; with no known
 * turn nothing stops. A failed Stop is only logged, under `failureMessage`:
 * the refusal stands either way.
 */
export function createCallingTurnStopper(
  deps: CallingTurnStopDeps,
  failureMessage: string,
): (call: AgentActionCall<CanopyInjectedToolRuntime>) => Promise<void> {
  const terminal =
    deps.terminal ??
    (async (): Promise<TerminalTurns> =>
      (
        await import('../integration/claude-terminal-session-service')
      ).getClaudeTerminalSessionService());
  return async (call) => {
    const scope = call.scope;
    if (!scope || !call.turnKey?.startsWith(`${scope.chatId}:`)) return;
    const chatId = scope.chatId;
    const turnId = call.turnKey.slice(chatId.length + 1);
    // A managed Claude terminal turn has no agent session for the native
    // Stop to reach, so its own terminal stops it.
    const terminalTurns = await terminal();
    const stop =
      terminalTurns.runningTurnUserMessageId(
        scope.workspaceId,
        scope.worktreeId,
        chatId,
      ) === turnId
        ? terminalTurns.interruptTurn({
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
            chatId,
            userMessageId: turnId,
          })
        : deps
            .runtime()
            .instruction(
              'core.chat.turn.cancel',
              { chatId, turnId, reason: 'user' },
              { caller: agentActionCaller(call, ['core.chat.write']) },
            );
    await stop.catch((error: unknown) =>
      logMainProcessWarn(failureMessage, error),
    );
  };
}
