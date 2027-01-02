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
  readonly transcriptDir?: string;
  readonly chatId: string;
  readonly title: string;
  readonly taskId?: string;
}

export interface WorkflowRunDialogState {
  readonly workflowTarget: WorkflowRunDialogTarget | null;
  readonly onWorkflowTargetChange: (
    target: WorkflowRunDialogTarget | null,
  ) => void;
}

export interface WorkflowRunDialogProps {
  readonly scope: SubagentHostScope;
  readonly target: WorkflowRunDialogTarget | null;
  readonly onClose: () => void;
}

export function WorkflowRunDialog({
  scope,
  target,
  onClose,
}: WorkflowRunDialogProps): JSX.Element {
  const paired = isPairedComputerId(scope.projectId);
  const taskId = target?.taskId;
  const chatId = target?.chatId;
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
