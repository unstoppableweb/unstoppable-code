import { memo, useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  AgentArtifactCarryReceiptV1,
  PipelineRunArtifactReceiptV1,
} from '@canopy/desktop-shared/types';
import {
  retainAppAdvisorWatchersBridge,
  useAppAdvisorWatchersStore,
} from '@/stores/appAdvisorWatchersStore';
import { useChatStore } from '@/stores/chatStore';
import type { AgentArtifactCarryRecord } from '@/stores/chat/agent-artifact-carry';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import {
  refreshGitHubWorkflowRunReceipt,
  selectPersistableCarryReceipts,
  selectWatchedCarryReceipts,
} from './agent-artifact-projection';

type CarryByTurn = Readonly<
  Record<string, readonly AgentArtifactCarryReceiptV1[]>
>;

interface WatchedRunCarryTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export function useRecordWatchedRunCarry(
  chatTarget: WatchedRunCarryTarget | undefined,
  ownerUserMessageId: string,
  knownPipelineRuns: Readonly<Record<string, PipelineRunArtifactReceiptV1>>,
  carryByTurn?: CarryByTurn,
): void {
  const { watchers, completedWatchers } = useAppAdvisorWatchersStore(
    useShallow((state) => ({
      watchers: state.watchers,
      completedWatchers: state.completedWatchers,
    })),
  );
  const summaries = usePipelineRunsStore(
    useShallow((state) => state.summaries),
  );
  const hasTarget = chatTarget !== undefined;
  useEffect(
    () => (hasTarget ? retainAppAdvisorWatchersBridge() : undefined),
    [hasTarget],
  );
  const carryReceipts = useMemo(
    () =>
      chatTarget === undefined
        ? []
        : selectPersistableCarryReceipts(
            selectWatchedCarryReceipts(
              knownPipelineRuns,
              summaries,
              watchers,
              chatTarget,
              completedWatchers,
            ),
            knownPipelineRuns,
          ),
    [chatTarget, completedWatchers, knownPipelineRuns, summaries, watchers],
  );
  const carryRefreshes = useMemo(() => {
    if (chatTarget === undefined || carryByTurn === undefined) return [];
    const known = [...watchers, ...completedWatchers];
    return Object.entries(carryByTurn).flatMap(([turnId, receipts]) => {
      const refreshed = receipts.flatMap((receipt) => {
        if (receipt.kind !== 'github_workflow_run') return [];
        const next = refreshGitHubWorkflowRunReceipt(receipt, known);
        return next === receipt ? [] : [next];
      });
      return refreshed.length === 0 ? [] : [{ turnId, refreshed }];
    });
  }, [carryByTurn, chatTarget, completedWatchers, watchers]);
  useEffect(() => {
    if (!chatTarget) return;
    const records: AgentArtifactCarryRecord[] = carryRefreshes.map(
      ({ turnId, refreshed }) => ({
        userMessageId: turnId,
        receipts: refreshed,
      }),
    );
    if (ownerUserMessageId && carryReceipts.length > 0) {
      records.push({
        userMessageId: ownerUserMessageId,
        receipts: carryReceipts,
      });
    }
    if (records.length === 0) return;
    useChatStore
      .getState()
      .recordAgentArtifactCarryForTurns(chatTarget, records);
  }, [carryReceipts, carryRefreshes, chatTarget, ownerUserMessageId]);
}

export const WatchedRunCarryRecorder = memo(function WatchedRunCarryRecorder({
  chatTarget,
  ownerUserMessageId,
  knownPipelineRuns,
  carryByTurn,
}: {
  readonly chatTarget: WatchedRunCarryTarget;
  readonly ownerUserMessageId: string;
  readonly knownPipelineRuns: Readonly<
    Record<string, PipelineRunArtifactReceiptV1>
  >;
  readonly carryByTurn?: CarryByTurn;
}): null {
  useRecordWatchedRunCarry(
    chatTarget,
    ownerUserMessageId,
    knownPipelineRuns,
    carryByTurn,
  );
  return null;
});
