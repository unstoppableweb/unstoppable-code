import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import type { DaemonAgentParentToolCall } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  hidingSettingsValues,
  type DaemonChatTurnApprovalPort,
} from './agent-claude-turn-approval-port';
import {
  delegateToolDetails,
  openDaemonChildApprovals,
} from './agent-delegated-child-approvals';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import type { DaemonTurnStarter } from './chat-turn-starter';
import type { DaemonParentCallDecision } from './daemon-parent-delegation';
import type { DaemonParentTurn } from './delegated-child-policy';

export interface DaemonParentApprovalOptions {
  readonly port: DaemonChatTurnApprovalPort;
  readonly dataRoot: string;
  readonly cwd: string;
  readonly storedMode: (scope: WorkerAgentTurnScope) => Promise<unknown>;
  readonly runningMode: (turnRunId: string) => unknown;
  readonly starter: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<DaemonTurnStarter>;
  readonly hide?: DaemonSecretHiding;
}

export async function approveDaemonParentCall(
  options: DaemonParentApprovalOptions,
  { turnRunId, turnId, scope }: DaemonParentTurn,
  call: DaemonAgentParentToolCall,
  signal: AbortSignal,
): Promise<DaemonParentCallDecision> {
  const { hide } = options;
  const approvals = await openDaemonChildApprovals({
    port: options.port,
    dataRoot: options.dataRoot,
    turnRunId,
    scope,
    harness: 'codex',
    cwd: options.cwd,
    signal,
    storedMode: () => options.storedMode(scope),
    runningMode: () => options.runningMode(turnRunId),
    starter: () => options.starter(scope, turnId),
    revisionKey: () => null,
    ...(hide && { hide }),
  });
  try {
    const { tool: toolName } = call;
    const target = { kind: 'tool', toolName } as const;
    const { workspaceId: projectId, worktreeId, chatId } = scope;
    const hideAll = await hidingSettingsValues(
      options.port,
      { projectId, worktreeId, chatId },
      signal,
      hide,
    );
    const { decision, stopTurn, unhidden } = await approvals.check(target, {
      title: `Use ${toolName}?`,
      details: delegateToolDetails(hideAll, toolName, call.arguments),
      suggestedTarget: target,
      toolUseId: `codex-${call.callId}`,
      signal,
    });
    return {
      allowed: decision === 'allow',
      ...(stopTurn === true && { stopTurn: true }),
      ...(unhidden !== undefined && { unhidden }),
    };
  } finally {
    approvals.dispose();
  }
}
