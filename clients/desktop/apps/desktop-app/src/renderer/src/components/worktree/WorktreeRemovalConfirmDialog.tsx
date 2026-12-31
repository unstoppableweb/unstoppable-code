import { useRemovalArchiveImpact } from '@/lib/archive-schedule-warning';
import { openAffectedWorkflow } from '@/lib/open-affected-workflow';
import type { JSX } from 'react';
import {
  WorktreeRemovalDialog,
  ArchiveScheduleWarning,
} from '@canopy/ui-shared/components';
import type { DiffStats } from '@canopy/desktop-shared/types';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { type WorktreeDeleteLabels } from '@canopy/ui-app';

export interface WorktreeArchiveConfirmationTarget {
  workspaceId: string;
  workspaceName: string;
  worktreeId: string;
  worktreeName: string;
  worktreeCreatedAt: string;
  branchName: string;
}

export interface WorktreeRemovalConfirmDialogProps {
  target: WorktreeArchiveConfirmationTarget;
  labels: WorktreeDeleteLabels;
  hasLocalWork: boolean;
  hasLineChanges: boolean;
  stats?: DiffStats;
  archiveInProgress: boolean;
  blocked: boolean;
  testIdSuffix?: string;
  onCancel: () => void;
  onConfirm: (deleteBranch: boolean) => void;
}

export function WorktreeRemovalConfirmDialog({
  target,
  labels,
  hasLocalWork,
  hasLineChanges,
  stats,
  archiveInProgress,
  blocked,
  testIdSuffix = '',
  onCancel,
  onConfirm,
}: WorktreeRemovalConfirmDialogProps): JSX.Element {
  const impact = useRemovalArchiveImpact(target.workspaceId, target.worktreeId);
  const affected = impact.schedules.length > 0;
  useCurrentUiStateReporter(`worktree.archiveDialog.${target.worktreeId}`, {
    open: true,
    workspaceId: target.workspaceId,
    worktreeId: target.worktreeId,
    branchName: target.branchName,
    archiveInProgress,
    blocked,
  });
  return (
    <WorktreeRemovalDialog
      confirmLabel={labels.dialogConfirmLabel}
      destructive={labels.dialogDestructive}
      identity={{
        workspaceName: target.workspaceName,
        worktreeName: target.worktreeName,
        worktreeId: target.worktreeId,
        branchName: target.branchName,
      }}
      localChanges={
        hasLocalWork
          ? hasLineChanges
            ? {
                insertions: stats?.insertions ?? 0,
                deletions: stats?.deletions ?? 0,
              }
            : {}
          : undefined
      }
      retentionSummary={labels.dialogSummary}
      retentionDetail={
        hasLocalWork ? labels.localWorkRetentionDetail : labels.retentionDetail
      }
      disabled={blocked || archiveInProgress || impact.checking}
      focusCancel={affected}
      confirmActionLabel={
        affected
          ? labels.dialogDestructive
            ? 'Delete anyway'
            : 'Archive anyway'
          : undefined
      }
      warning={
        affected ? (
          <ArchiveScheduleWarning
            schedules={impact.schedules}
            scope="task"
            action={labels.dialogDestructive ? 'delete' : 'archive'}
            onOpenWorkflow={(schedule) => {
              onCancel();
              openAffectedWorkflow(schedule);
            }}
          />
        ) : undefined
      }
      testIdSuffix={testIdSuffix}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
