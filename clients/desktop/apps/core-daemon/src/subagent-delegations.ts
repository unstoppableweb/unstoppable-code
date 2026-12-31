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
    !record.capabilityGrant?.loaded.length &&
    !record.authorityRevoked &&
    record.interruptedGeneration !== params.runGeneration &&
    !state.stopReason &&
    !stop &&
    Boolean(record.executionCwd) === (record.task.isolation === 'worktree') &&
    record.isolationReady !== false &&
    (!record.inheritedCwd || record.parent.depth > 0)
  );
}

export function daemonSubagentPorts(options: {
  dataRoot: string;
  repository: () =>
    | Pick<ChatStateV2Repository, 'getTurnLaunchAttempts' | 'getState'>
    | undefined;
  holdsRun: (id: string) => boolean;
  liveRun: (scope: WorkerAgentSubagentRunParams['scope']) => string | undefined;
  nativeTurn: (id: string) => string | undefined;
  userTurn?: (id: string) => string | undefined;
  isBound: (id: string, nativeTurnId: string) => boolean;
  stopping?: SubagentAdmissionPorts['stopping'];
  admittedRevision: (id: string) => number | null;
  approvals: SubagentAdmissionPorts['approvals'];
  onError?: SubagentAdmissionPorts['onError'];
}): SubagentAdmissionPorts {
  const directory = createDaemonDelegationDirectory(options.dataRoot);
  const held: SubagentAdmissionPorts['live'] = (scope, session) =>
    options.holdsRun(session.turnRunId) &&
    options.liveRun(scope) === session.turnRunId;
  return {
    approvals: options.approvals,
    live: (scope, session) =>
      held(scope, session) &&
      options.isBound(session.turnRunId, session.nativeTurnId),
    current: (scope, session) =>
      held(scope, session) &&
      (options.nativeTurn(session.turnRunId) === session.nativeTurnId ||
        options.userTurn?.(session.turnRunId) === session.nativeTurnId),
    ...(options.stopping && { stopping: options.stopping }),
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
        await repository.getTurnLaunchAttempts(target, {
          initializeIfMissing: false,
        }),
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
      const policyRevision = options.admittedRevision(turnRunId);
      if (policyRevision === null) return undefined;
      const storage = new FileDelegationStorage(
        join(directory(target), 'runs'),
      );
      const record = await storage.loadOne(params.delegationId);
      if (!record?.route || !starting(record, params)) return undefined;
      const { depth, turnId } = record.parent;
      const userTurnId = options.userTurn?.(turnRunId);
      const nativeTurnId =
        depth === 0 && userTurnId !== undefined && turnId === userTurnId
          ? userTurnId
          : (options.nativeTurn(turnRunId) ??
            (depth > 0 ? userTurnId : undefined));
      if (!nativeTurnId || (depth === 0 && turnId !== nativeTurnId))
        return undefined;
      const session = { turnRunId, turnId: attempt.messageId, nativeTurnId };
      const state = await repository.getState(target, {
        chatIds: [scope.chatId],
      });
      const tab = state.tabsFile.tabs.find((each) => each.id === scope.chatId);
      if (
        !tab ||
        tab.kind === 'file' ||
        (depth === 0 && tab.providerType !== record.parent.harnessId) ||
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
