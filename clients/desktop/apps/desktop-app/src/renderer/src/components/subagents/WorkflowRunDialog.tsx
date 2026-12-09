import { useEffect, type JSX } from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  PairedWorkflowRunView,
  WorkflowRunView,
} from '@/components/activity/WorkflowRunView';
import { CHAT_MARKDOWN_OPTIONS } from '@/components/chat/ChatBlockRenderer';
import { DialogModal } from '@/components/shared/DialogModal';
import { useWorkflowRun } from '@/hooks/useWorkflowRun';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { isTerminalStatus } from '@/components/activity/utils';
import { reportBackgroundProcessSelection } from '@/lib/current-ui-state/backgroundProcessesUiState';
import { useActivityStore } from '@/stores/activityStore';
import { subagentScopeKey, type SubagentHostScope } from './subagent-scope';

export interface WorkflowRunDialogTarget {
  readonly runId: string;
  /** This computer's run dir; a paired chat's receipt names none. */
  readonly transcriptDir?: string;
  /** The root chat that launched the run. */
  readonly chatId: string;
  readonly title: string;
  /** The run's background task, when its launch receipt named one. */
  readonly taskId?: string;
}

export interface WorkflowRunDialogProps {
  readonly scope: SubagentHostScope;
  readonly target: WorkflowRunDialogTarget | null;
  readonly onClose: () => void;
}

/**
 * Reuses the activity surface for a workflow run opened from subagents. It
 * reports the run as the selected background process while open, as the
 * chat's own workflow modal does, so App Advisor sees the same UI state.
 */
export function WorkflowRunDialog({
  scope,
  target,
  onClose,
}: WorkflowRunDialogProps): JSX.Element {
  const paired = isPairedComputerId(scope.projectId);
  const taskId = target?.taskId;
  const chatId = target?.chatId;
  // A paired run whose task, in its own chat, has ended stops polling there.
  const processEnded = useActivityStore((state): boolean => {
    const process = paired
      ? state.bgProcesses[subagentScopeKey(scope)]?.find(
          (candidate) =>
            taskId !== undefined &&
            candidate.taskId === taskId &&
            candidate.chatId === chatId,
        )
      : undefined;
    return process !== undefined && isTerminalStatus(process.status);
  });
  const workflow = useWorkflowRun(
    paired ? undefined : target?.transcriptDir,
    paired ? undefined : target?.runId,
    false,
  );

  useEffect(() => {
    if (!taskId) return undefined;
    const report = (selectedTaskId: string | null): void =>
      reportBackgroundProcessSelection({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        processes:
          useActivityStore.getState().bgProcesses[subagentScopeKey(scope)] ??
          [],
        selectedTaskId,
      });
    report(taskId);
    return (): void => report(null);
  }, [scope, taskId]);

  if (!target) return <></>;

  return (
    <DialogModal
      onClose={onClose}
      title={<span className={POSTHOG_REPLAY_MASK_CLASS}>{target.title}</span>}
      maxWidth="3xl"
      dataTestId="subagent-workflow-dialog"
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {paired ? (
          // Read on its computer by the root chat's ids (CAN-9433).
          <PairedWorkflowRunView
            projectId={scope.projectId}
            worktreeId={scope.worktreeId}
            chatId={target.chatId}
            runId={target.runId}
            processStatusTerminal={processEnded}
            markdownOptions={CHAT_MARKDOWN_OPTIONS}
          />
        ) : (
          <WorkflowRunView
            run={workflow.run}
            transcriptDir={target.transcriptDir}
            loading={workflow.loading}
          />
        )}
      </div>
    </DialogModal>
  );
}
