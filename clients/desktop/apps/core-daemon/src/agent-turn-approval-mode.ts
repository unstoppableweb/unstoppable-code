import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import {
  isApprovalModeDowngrade,
  lessPermissiveApprovalMode,
} from '@canopy/core-runtime/node/agent/approvals/approvals-persistence';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  isApprovalMode,
  type ApprovalMode,
} from '@canopy/protocol/approval-policy';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';

export { isApprovalModeDowngrade };

export function claudeTurnApprovalMode(turn: {
  readonly stored: unknown;
  readonly admitted: unknown;
  readonly restricted: boolean;
}): ApprovalMode {
  const { stored, admitted, restricted } = turn;
  if (restricted || !isApprovalMode(stored) || !isApprovalMode(admitted))
    return 'ask';
  return lessPermissiveApprovalMode(stored, admitted);
}

export interface DaemonClaudeTurnMode {
  current(): ApprovalMode;
  start(): Promise<ApprovalMode>;
  change(requested: unknown): Promise<ApprovalMode>;
  keep(mode: ApprovalMode): void;
}

export function createDaemonClaudeTurnMode(options: {
  readonly readStored: () => Promise<unknown>;
  readonly admitted: unknown;
  readonly restricted: boolean;
}): DaemonClaudeTurnMode {
  const { restricted } = options;
  let { admitted } = options;
  let mode: ApprovalMode = 'ask';
  let reads = 0;
  let answered = 0;
  const read = async (): Promise<ApprovalMode> => {
    reads += 1;
    const own = reads;
    const stored = await Promise.resolve()
      .then(options.readStored)
      .catch((): undefined => undefined);
    if (own < answered) return mode;
    answered = own;
    mode = claudeTurnApprovalMode({
      stored,
      admitted: own === reads ? admitted : mode,
      restricted,
    });
    return mode;
  };
  return {
    current: () => mode,
    start: read,
    change: (requested) => {
      admitted = requested;
      mode = claudeTurnApprovalMode({ stored: mode, admitted, restricted });
      return read();
    },
    keep: (old) => {
      reads += 1;
      admitted = old;
      mode = old;
    },
  };
}

export type DaemonStoredApprovalModeReader = (
  scope: WorkerAgentTurnScope,
) => Promise<ApprovalMode | undefined>;

export function createDaemonStoredApprovalModes(options: {
  readonly getRepository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  readonly approvalDefault?: (
    scope: WorkerAgentTurnScope,
  ) => Promise<string | undefined>;
}): DaemonStoredApprovalModeReader {
  return async (scope) => {
    try {
      const repository = options.getRepository();
      if (!repository) return undefined;
      const chat = {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
      };
      const { tabsFile } = await runWorkflowScopeHostWork([chat], () =>
        repository.getState(chat, { chatIds: [] }),
      );
      const tab = tabsFile.tabs.find(({ id }) => id === scope.chatId);
      if (!tab || tab.kind === 'file') return undefined;
      const stored: unknown =
        tab.approvalMode ?? (await options.approvalDefault?.(scope));
      return isApprovalMode(stored) ? stored : undefined;
    } catch {
      return undefined;
    }
  };
}
