import { join } from 'node:path';
import type { StoredDelegation } from '@canopy/core-runtime/node/chat/delegation/broker';
import { FileDelegationStorage } from '@canopy/core-runtime/node/chat/delegation/storage';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { type WorkerAgentSubagentRunParams } from '@canopy/protocol/canopy-core/worker/agent-subagent-run';
import { CoreChatTurnLaunchIntentSchema } from '@canopy/protocol/canopy-core';
import { isDaemonWorktreeScope } from './agent-turn-approval-authority';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import { createDaemonDelegationDirectory } from './delegation-control';
import type { SubagentAdmissionPorts } from './subagent-admission';

function starting(
  record: StoredDelegation,
  params: WorkerAgentSubagentRunParams,
): boolean {
  const { launch, state, admission } = record;
  const stop =
    record.version === 3
      ? (record.receipts.activeStop ?? record.receipts.stopFence)
      : record.stopRequested;
  return (
    launch.phase === 'starting' &&
    state.status === 'pending' &&
    launch.delegationId === params.delegationId &&
    state.delegationId === params.delegationId &&
    launch.runGeneration === params.runGeneration &&
    state.runGeneration === params.runGeneration &&
    launch.launchKey === params.delegationRef?.launchKey &&
    (!admission ||
      (admission.state === 'granted' &&
        admission.runGeneration === params.runGeneration)) &&
    !record.capabilityGrant &&
    !record.authorityRevoked &&
    !record.interruptedGeneration &&
    !state.stopReason &&
    !stop &&
    !record.executionCwd &&
    !record.inheritedCwd
  );
}

/**
 * Lookup only. Never open an actor, replay a journal or create a missing
 * directory. The parent is the chat's one accepted launch attempt whose turn
 * run the chat turn hand-offs still hold, on that chat's own provider.
 */
export function daemonSubagentPorts(options: {
  dataRoot: string;
  repository: () =>
    | Pick<ChatStateV2Repository, 'getTurnLaunchAttempts' | 'getState'>
    | undefined;
  holdsRun: (id: string) => boolean;
  liveRun: (scope: WorkerAgentSubagentRunParams['scope']) => string | undefined;
  nativeTurn: (id: string) => string | undefined;
  /** The revision this daemon admitted a held parent run at; else null. */
  admittedRevision: (id: string) => number | null;
  approvals: SubagentAdmissionPorts['approvals'];
  onError?: SubagentAdmissionPorts['onError'];
}): SubagentAdmissionPorts {
  const directory = createDaemonDelegationDirectory(options.dataRoot);
  const current: SubagentAdmissionPorts['current'] = (scope, session) =>
    options.holdsRun(session.turnRunId) &&
    options.liveRun(scope) === session.turnRunId &&
    options.nativeTurn(session.turnRunId) === session.nativeTurnId;
  return {
    approvals: options.approvals,
    current,
    ...(options.onError && { onError: options.onError }),
    resolve: async (params) => {
      const { scope, delegationRef } = params;
      const repository = options.repository();
      if (
        !repository ||
        !delegationRef ||
        !isDaemonWorktreeScope(scope) ||
        !isValidId(scope.workspaceId) ||
        !isValidId(scope.worktreeId)
      )
        return undefined;
      const target = {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
      };
      const ledger = new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(target),
        0,
      );
      const accepted = ledger
        .toLedger()
        .records.filter(
          (row) => row.chatId === scope.chatId && row.state === 'accepted',
        );
      const [attempt] = accepted;
      if (accepted.length !== 1 || !attempt?.claim) return undefined;
      const intent = CoreChatTurnLaunchIntentSchema.safeParse(attempt.intent);
      if (!intent.success) return undefined;
      const { turnRunId } = attempt.claim;
      if (!options.holdsRun(turnRunId) || options.liveRun(scope) !== turnRunId)
        return undefined;
      const nativeTurnId = options.nativeTurn(turnRunId);
      if (!nativeTurnId) return undefined;
      const session = { turnRunId, turnId: attempt.messageId, nativeTurnId };
      // The parent launched at the revision this daemon recorded for its send.
      // The stored intent names the sender's own counter, so comparing that
      // one would refuse a current parent, or pass a stale one by coincidence.
      const policyRevision = options.admittedRevision(session.turnRunId);
      if (policyRevision === null) return undefined;
      const storage = new FileDelegationStorage(
        join(directory(target), 'runs'),
      );
      const record = await storage.loadOne(params.delegationId);
      if (!record?.route || !starting(record, params)) return undefined;
      // A resumed message keeps its id but belongs to a different native turn.
      if (record.parent.depth === 0 && record.parent.turnId !== nativeTurnId)
        return undefined;
      // The parent's harness is the chat's own provider, as its turn ran.
      const state = await repository.getState(target, {
        chatIds: [scope.chatId],
      });
      const tab = state.tabsFile.tabs.find((each) => each.id === scope.chatId);
      if (
        !tab ||
        tab.kind === 'file' ||
        tab.providerType !== record.parent.harnessId ||
        (tab.executionHarness !== undefined &&
          tab.executionHarness !== tab.providerType)
      )
        return undefined;
      return {
        session,
        intent: {
          ...intent.data,
          approval: { ...intent.data.approval, policyRevision },
        },
        request: {
          delegationId: record.state.delegationId,
          runGeneration: record.state.runGeneration,
          launchKey: record.launch.launchKey,
          parent: record.parent,
          route: record.route,
          task: record.task,
          ...(record.resumeSessionId && {
            resumeSessionId: record.resumeSessionId,
          }),
        },
      };
    },
  };
}
