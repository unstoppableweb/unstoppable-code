import type {
  WorkerAgentAppTool,
  WorkerAgentAppToolResult,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DaemonAppToolRunRequest } from './agent-app-tool-requests';
import { interfaceRequestRefused } from './agent-interface-requests';
import type { DaemonAppChat, DaemonAppChatTool } from './app-chat-tools';
import {
  DAEMON_APP_TOOL_NOT_APPROVED,
  DAEMON_APP_TOOL_STARTER_REFUSED,
} from './canopy-turn-interface-tools';
import { DAEMON_TURN_TOOL_BETWEEN_TURNS } from './canopy-turn-tools';
import type { DaemonTurnStarter } from './chat-turn-starter';

export interface DaemonAppChatAppToolPorts {
  readonly runAppTool: (
    request: DaemonAppToolRunRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentAppToolResult>;
  readonly startedByPerson: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly turnStarter: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<DaemonTurnStarter>;
}

export function appChatAppTool(
  chat: DaemonAppChat,
  tool: WorkerAgentAppTool,
  ports: DaemonAppChatAppToolPorts,
): DaemonAppChatTool['run'] {
  const { scope } = chat;
  return async (input, { toolUseId, signal }) => {
    const turn = chat.turn();
    if (!turn || turn.signal.aborted)
      throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
    const approvalMode = await chat.approvedMode(tool, input, toolUseId);
    if (approvalMode === undefined || toolUseId === undefined)
      throw interfaceRequestRefused(DAEMON_APP_TOOL_NOT_APPROVED);
    const [starter, person] = await Promise.all([
      ports.turnStarter(scope, turn.messageId),
      ports.startedByPerson(scope, turn.messageId),
    ]);
    if (starter !== 'ordinary')
      throw interfaceRequestRefused(DAEMON_APP_TOOL_STARTER_REFUSED);
    if (chat.turn()?.messageId !== turn.messageId || turn.signal.aborted)
      throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
    return ports.runAppTool(
      {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
        messageId: turn.messageId,
        toolUseId,
        cwd: turn.cwd,
        approvalMode,
        startedBy: person ? 'person' : 'other',
        botModeOrigins: [],
        tool,
        input,
      },
      signal ? AbortSignal.any([turn.signal, signal]) : turn.signal,
    );
  };
}
