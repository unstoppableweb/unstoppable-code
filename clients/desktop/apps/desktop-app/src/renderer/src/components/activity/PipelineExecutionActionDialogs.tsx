import { lazy, Suspense, type JSX } from 'react';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import type { PlanReadyPipelineModalOnRun } from '@/components/chat/PlanReadyPipelineModal';
import { PipelineReportModal } from './PipelineReportModal';

const PlanReadyPipelineModal = lazy(() =>
  import('@/components/chat/PlanReadyPipelineModal').then((module) => ({
    default: module.PlanReadyPipelineModal,
  })),
);

export interface PipelineExecutionReportDialog {
  executionId: string;
  pipelineName: string;
  ownerDocument?: Document;
}

export interface PipelineExecutionFollowUpDialog {
  execution: ExecutionState;
  ownerDocument?: Document;
}

export function PipelineExecutionActionDialogs({
  report,
  onCloseReport,
  followUp,
  followUpRunning,
  followUpError,
  followUpErrorRecorded,
  onCloseFollowUp,
  onRunFollowUp,
}: {
  report: PipelineExecutionReportDialog | null;
  onCloseReport: () => void;
  followUp: PipelineExecutionFollowUpDialog | null;
  followUpRunning: boolean;
  followUpError: string | null;
  followUpErrorRecorded: boolean;
  onCloseFollowUp: () => void;
  onRunFollowUp: PlanReadyPipelineModalOnRun;
}): JSX.Element {
  return (
    <>
      {report ? (
        <PipelineReportModal
          executionId={report.executionId}
          pipelineName={report.pipelineName}
          onClose={onCloseReport}
          ownerDocument={report.ownerDocument}
        />
      ) : null}
      {followUp ? (
        <Suspense fallback={null}>
          <PlanReadyPipelineModal
            projectId={followUp.execution.project_id}
            worktreeId={followUp.execution.worktree_id}
            onClose={onCloseFollowUp}
            onRun={onRunFollowUp}
            isRunning={followUpRunning}
            runError={followUpError}
            runErrorRecorded={followUpErrorRecorded}
            ownerDocument={followUp.ownerDocument}
          />
        </Suspense>
      ) : null}
    </>
  );
}
