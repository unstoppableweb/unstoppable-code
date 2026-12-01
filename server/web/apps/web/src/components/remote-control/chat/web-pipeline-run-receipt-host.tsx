'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import {
  isPipelineExecutionActiveStatus,
  type PipelineRunExecutionState,
} from '@canopy/ui-app';
import type {
  PipelineRunReceiptActions,
  PipelineRunReceiptHost,
  PipelineRunReceiptPending,
} from '@canopy/ui-app/agent-activity';
import {
  pipelineRunRowId,
  toPipelineRunExecutionState,
  toPipelineRunSummary,
} from '@/lib/remote-control/pipeline-projection';
import { buildPipelineCancelCommand } from '../pipeline-commands';
import type { RemoteControlPanelProps } from '../remote-control-panel-stub';
import { selectPipelineRunsForWorktree } from '../remote-control-pipeline-runs-section';
import type { RemoteControlSessionShellState } from '../remote-control-types';

export interface WebPipelineRunReceiptHostArgs {
  readonly state: RemoteControlSessionShellState;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly capabilities: Pick<CanopyCapabilities, 'pipelines'>;
  /** True while the Portal cannot send commands, as for the Activity rail. */
  readonly commandsDisabled?: boolean;
  readonly onSendCommand?: RemoteControlPanelProps['onSendCommand'];
}

/**
 * The Portal's host for the pipeline run cards in a worktree chat: the
 * worktree's runs from session state, and Cancel through the same
 * `portal.pipeline.cancel` command the Activity rail sends. Cancel exists only
 * when the target can execute pipelines, commands are enabled and a command
 * transport is wired; the other run actions stay in the Activity rail, so
 * their chips are absent.
 */
export function useWebPipelineRunReceiptHost({
  state,
  workspaceLocalId,
  worktreeLocalId,
  capabilities,
  commandsDisabled = false,
  onSendCommand,
}: WebPipelineRunReceiptHostArgs): PipelineRunReceiptHost {
  // Keyed on the run list, which keeps its identity across chat and other
  // session deltas, so the host object stays stable between run updates.
  const pipelineRuns = state.pipelineRuns;
  const { summaries, statesById } = useMemo(() => {
    const runs = selectPipelineRunsForWorktree(
      { pipelineRuns },
      workspaceLocalId,
      worktreeLocalId,
    );
    const states: Record<string, PipelineRunExecutionState> = {};
    for (const run of runs)
      states[pipelineRunRowId(run)] = toPipelineRunExecutionState(run);
    return {
      summaries: runs.map((run) => toPipelineRunSummary(run)),
      statesById: states,
    };
  }, [pipelineRuns, workspaceLocalId, worktreeLocalId]);

  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [cancelCommandId, setCancelCommandId] = useState<string | null>(null);
  const cancellingRef = useRef<string | null>(null);
  const clearCancelling = useCallback((executionId: string): void => {
    if (cancellingRef.current !== executionId) return;
    cancellingRef.current = null;
    setCancellingId(null);
    setCancelCommandId(null);
  }, []);

  // The cancel settles through the run's own status; a run that is already
  // terminal, or that session state never had, cannot leave Cancel pending.
  // A completed or failed cancel command also settles it, as in the Activity
  // rail, so a run the executor kept running does not stay "Cancelling…".
  const { completedCommandIds, failedCommandErrors } = state;
  useEffect(() => {
    if (cancellingId === null) return;
    const run = summaries.find((summary) => summary.id === cancellingId);
    const commandSettled =
      cancelCommandId !== null &&
      (completedCommandIds.includes(cancelCommandId) ||
        failedCommandErrors[cancelCommandId] !== undefined);
    if (
      run === undefined ||
      !isPipelineExecutionActiveStatus(run.status) ||
      commandSettled
    )
      clearCancelling(cancellingId);
  }, [
    cancelCommandId,
    cancellingId,
    clearCancelling,
    completedCommandIds,
    failedCommandErrors,
    summaries,
  ]);

  const canCancel = capabilities.pipelines === 'execute' && !commandsDisabled;
  const actions = useMemo((): PipelineRunReceiptActions => {
    if (!canCancel || onSendCommand === undefined) return {};
    return {
      onCancel: (executionId: string): void => {
        if (cancellingRef.current !== null) return;
        cancellingRef.current = executionId;
        setCancellingId(executionId);
        void onSendCommand(
          buildPipelineCancelCommand(executionId, {
            workspaceLocalId,
            worktreeLocalId,
          }),
        ).then(
          (result) => {
            if (result.error !== undefined) clearCancelling(executionId);
            else if (cancellingRef.current === executionId)
              setCancelCommandId(result.commandId);
          },
          () => clearCancelling(executionId),
        );
      },
    };
  }, [
    canCancel,
    clearCancelling,
    onSendCommand,
    workspaceLocalId,
    worktreeLocalId,
  ]);
  const pending = useMemo(
    (): PipelineRunReceiptPending => ({ cancellingId }),
    [cancellingId],
  );

  return useMemo(
    (): PipelineRunReceiptHost => ({
      summaries,
      statesById,
      actions,
      pending,
    }),
    [actions, pending, statesById, summaries],
  );
}
