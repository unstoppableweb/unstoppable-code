import { DelegationFeedHandoff } from '@canopy/core-runtime/node/chat/delegation/feed-handoff';
import type { DelegationFeedHooks } from '@canopy/core-runtime/node/chat/delegation/projections';
import type {
  AgentRunRequest,
  DelegationParentContext,
} from '@canopy/core-runtime/node/chat/delegation/types';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import { AGENT_DELEGATION_TASK_IDS_MAX } from '@canopy/protocol/delegation';
import type { DaemonChatLedger, DaemonChatLedgers } from './canopy-turn-ledger';
import {
  daemonChildHarness,
  type DaemonParentTurn,
} from './delegated-child-policy';

export interface DelegateFeed {
  readonly handoff: Pick<
    DelegationFeedHandoff,
    'validateTaskIds' | 'onAdmitted'
  >;
  readonly hooks: DelegationFeedHooks;
  dispose(): void;
}

export interface ChildFeed extends DelegateFeed {
  readonly tools: Pick<DaemonChatLedger, 'execute'>;
  systemPrompt(): string;
}

export interface DelegateFeeds {
  ofTurn(params: DaemonParentTurn): Promise<DelegateFeed | undefined>;
  ofChild(
    request: AgentRunRequest,
    cwdRootId: string,
    isLive: () => boolean,
  ): Promise<ChildFeed | undefined>;
}

export function createDelegateFeeds(options: {
  readonly open: () => DaemonChatLedgers | undefined;
  readonly reportError: (error: unknown) => void;
}): DelegateFeeds {
  const feedOf = (ledger: DaemonChatLedger): DelegateFeed | undefined => {
    const { delegationFeed } = ledger;
    if (!delegationFeed) return undefined;
    const handoff = new DelegationFeedHandoff(
      delegationFeed,
      options.reportError,
    );
    return {
      handoff,
      hooks: {
        readFeedSummary: (_parent, delegationId) =>
          handoff.readFeedSummary(delegationId),
        readFeedAssignment: (_parent, task, delegationId) =>
          handoff.readFeedAssignment(task, delegationId),
      },
      dispose: () => ledger.dispose(),
    };
  };
  const opened = async <Feed>(
    ledger: DaemonChatLedger | null | undefined,
    use: (ledger: DaemonChatLedger, feed: DelegateFeed) => Feed | Promise<Feed>,
  ): Promise<Feed | undefined> => {
    const feed = ledger && feedOf(ledger);
    if (!ledger || !feed) {
      ledger?.dispose();
      return undefined;
    }
    return use(ledger, feed);
  };
  const chatOf = (
    { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
    cwdRootId: string,
  ): Parameters<DaemonChatLedgers['open']>[0]['chat'] => ({
    projectId,
    worktreeId,
    chatId,
    cwdRootId,
  });
  const parentOf = ({
    parentDelegationId,
    parentDescription,
  }: DelegationParentContext): NonNullable<
    Parameters<DaemonChatLedgers['open']>[0]['delegate']
  >['parent'] =>
    parentDelegationId === undefined
      ? { kind: 'chat' }
      : {
          kind: 'managed_delegation',
          delegationId: parentDelegationId,
          description: parentDescription ?? null,
        };
  return {
    ofTurn: async ({ scope, providerId, model, launch }) => {
      const harness = daemonChildHarness(providerId);
      if (!harness || !launch?.model) return undefined;
      const { thinkingLevel } = launch.model;
      return opened(
        await options.open()?.open({
          chat: chatOf(scope, launch.cwdRootId),
          harness,
          readSettings: () => ({
            model,
            thinkingEffort: thinkingLevel,
            planMode: launch.mode.planMode === true,
          }),
        }),
        (_ledger, feed) => feed,
      );
    },
    ofChild: async (request, cwdRootId, isLive) => {
      const { parent, route, task, delegationId, runGeneration } = request;
      const harness = daemonChildHarness(route.harnessId);
      if (!harness) return undefined;
      const scope = {
        workspaceId: parent.projectId,
        worktreeId: parent.worktreeId,
        chatId: parent.chatId,
      };
      return opened(
        await options.open()?.open({
          chat: chatOf(scope, cwdRootId),
          harness,
          readSettings: () => ({
            model: route.runtimeModelId,
            thinkingEffort: route.effectiveThinkingLevel ?? null,
            planMode: false,
          }),
          delegate: {
            delegationId,
            description: task.description,
            runGeneration,
            parent: parentOf(parent),
            isLive,
          },
        }),
        async (ledger, feed) => {
          const assigned = await ledger.assignedPrompt(
            (task.taskIds ?? []).slice(0, AGENT_DELEGATION_TASK_IDS_MAX),
          );
          return {
            ...feed,
            tools: {
              execute: (key, rawArgs, invocation) =>
                ledger.execute(key, rawArgs, invocation),
            },
            systemPrompt: () =>
              [ledger.systemPrompt(), assigned].filter(Boolean).join('\n'),
          };
        },
      );
    },
  };
}
