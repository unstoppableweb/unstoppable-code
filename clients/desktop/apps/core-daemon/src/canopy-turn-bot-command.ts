import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { BotTurnAgent } from '@canopy/protocol/canopy-core';
import {
  createDaemonChatTurnApprovalSession,
  DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN,
} from './agent-claude-turn-approvals';
import type { DaemonChatTurnApprovalPort } from './agent-claude-turn-approval-port';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import { daemonTurnApprovalPolicy } from './agent-turn-approval-policy';

export interface DaemonBotCommandRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly turnRunId: string;
  readonly harness: BotTurnAgent;
  readonly mode: ApprovalMode;
  readonly targetProjectId: string;
  readonly command: string;
  readonly cwd: string;
  readonly intervalSeconds: number;
  readonly maxAttempts: number;
  readonly toolUseId?: string;
}

export type DaemonBotCommandApproval = (
  request: DaemonBotCommandRequest,
  signal: AbortSignal,
) => Promise<boolean | typeof DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN>;

export function createDaemonBotCommandApproval(options: {
  readonly dataRoot: string;
  readonly port: () => DaemonChatTurnApprovalPort | undefined;
  readonly runsOllama: (turnRunId: string) => boolean;
  readonly hiding?: (
    chat: Pick<DaemonBotCommandRequest, 'projectId' | 'worktreeId' | 'chatId'>,
    cwd: string,
  ) => DaemonSecretHiding;
}): DaemonBotCommandApproval {
  return async (request, signal) => {
    const port = options.port();
    if (!port) return false;
    const { targetProjectId, command, cwd, mode, toolUseId } = request;
    const { promptMs, chatRules, settingsValues } = port;
    const { projectId, worktreeId, chatId } = request;
    const chat = { projectId, worktreeId, chatId };
    const hide = options.hiding?.(chat, cwd);
    const session = createDaemonChatTurnApprovalSession({
      port: {
        readRules: () => port.readRules(targetProjectId),
        saveRule: (scope, _bot, rule) =>
          port.saveRule(scope, targetProjectId, rule),
        open: (params, openSignal) => port.open(params, openSignal),
        ...(chatRules && { chatRules }),
        ...(settingsValues && { settingsValues }),
        ...(promptMs !== undefined && { promptMs }),
      },
      turn: () => ({ turnRunId: request.turnRunId, signal }),
      ...chat,
      workspaceRoot: cwd,
      ...(hide && { hide }),
      provider: request.harness,
      ...(options.runsOllama(request.turnRunId) && { shownProvider: 'ollama' }),
      waitsForAnswer: true,
      policy: daemonTurnApprovalPolicy({
        dataRoot: options.dataRoot,
        workspaceId: targetProjectId,
        cwd,
        mode: () => mode,
      }),
      sessionRules: [],
    });
    try {
      const outcome = await session.check(
        { kind: 'command', command, cwd },
        {
          title: 'Watch this command?',
          description: `In ${cwd}; up to ${request.maxAttempts} attempts, ${request.intervalSeconds} seconds between attempts, 60-second timeout each.`,
          details: { kind: 'command', command },
          signal,
          ...(toolUseId !== undefined && { toolUseId }),
        },
      );
      return outcome.message === DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN
        ? DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN
        : outcome.decision === 'allow' && !signal.aborted;
    } finally {
      session.dispose();
    }
  };
}
