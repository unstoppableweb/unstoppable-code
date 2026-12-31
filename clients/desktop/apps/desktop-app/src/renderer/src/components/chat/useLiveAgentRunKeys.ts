import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { PipelineRunArtifactReceiptV1 } from '@canopy/desktop-shared/types';
import { normalizePipelineRunStatus } from '@canopy/ui-app/agent-activity';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import { useChatBackgroundWorkStore } from '@/stores/chatBackgroundWorkStore';
import {
  isExecutionRecordMissing,
  usePipelineRunsStore,
} from '@/stores/pipelineRunsStore';
import { selectWatchedCarryReceipts } from './agent-artifact-projection';

const NO_KEYS: ReadonlySet<string> = new Set();
const LIVE_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'running',
  'paused',
]);

export function useLiveAgentRunKeys(
  chatTarget:
    | { projectId: string; worktreeId: string; chatId: string }
    | undefined,
  knownPipelineRuns: Readonly<Record<string, PipelineRunArtifactReceiptV1>>,
  chatPipelineRuns: readonly PipelineRunArtifactReceiptV1[],
): ReadonlySet<string> {
  const { watchers, completedWatchers } = useAppAdvisorWatchersStore(
    useShallow((state) => ({
      watchers: state.watchers,
      completedWatchers: state.completedWatchers,
    })),
  );
  const projectId = chatTarget?.projectId;
  const worktreeId = chatTarget?.worktreeId;
  const chatId = chatTarget?.chatId;
  const joinedKeys = usePipelineRunsStore((state) => {
    if (!projectId || !worktreeId || !chatId) return '';
    const isRecordMissing = (executionId: string): boolean =>
      isExecutionRecordMissing(state, executionId);
    const keys = new Set(
      selectWatchedCarryReceipts(
        knownPipelineRuns,
        state.summaries,
        watchers,
        {
          projectId,
          worktreeId,
          chatId,
        },
        completedWatchers,
      )
        .filter((receipt) =>
          receipt.kind === 'pipeline_run'
            ? !isRecordMissing(receipt.executionId)
            : receipt.kind !== 'github_workflow_run' ||
              (receipt.state.kind !== 'terminal' &&
                !(
                  receipt.state.kind === 'unsupported' && receipt.state.terminal
                )),
        )
        .map((receipt) => receipt.dedupeKey),
    );
    const runs = chatPipelineRuns;
    if (runs.length > 0) {
      const summaryStatus = new Map(
        state.summaries.map((summary) => [summary.id, summary.status]),
      );
      for (const receipt of runs) {
        if (isRecordMissing(receipt.executionId)) continue;
        const status = normalizePipelineRunStatus(
          state.statesById[receipt.executionId]?.status ??
            state.rowStatesById[receipt.executionId]?.status ??
            summaryStatus.get(receipt.executionId) ??
            receipt.initialStatus,
        );
        if (LIVE_STATUSES.has(status)) keys.add(receipt.dedupeKey);
      }
    }
    return Array.from(keys).sort().join('\n');
  });
  return useMemo(
    () => (joinedKeys ? new Set(joinedKeys.split('\n')) : NO_KEYS),
    [joinedKeys],
  );
}

export function useMissingPipelineRunKeys(
  chatKey: string | null,
): ReadonlySet<string> {
  const runs = useChatBackgroundWorkStore((state) =>
    chatKey === null ? undefined : state.byChat[chatKey],
  );
  const joined = usePipelineRunsStore((state) => {
    if (runs === undefined) return '';
    return Object.entries(runs)
      .filter(
        ([, receipt]) =>
          receipt.kind === 'pipeline_run' &&
          isExecutionRecordMissing(state, receipt.executionId),
      )
      .map(([runKey]) => runKey)
      .sort()
      .join('\n');
  });
  return useMemo(
    () => (joined === '' ? NO_KEYS : new Set(joined.split('\n'))),
    [joined],
  );
}
