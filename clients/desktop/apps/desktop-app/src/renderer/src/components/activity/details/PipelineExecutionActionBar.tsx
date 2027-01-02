import type { JSX, ReactNode } from 'react';
import type { AppAdvisorWatcherSummary } from '@canopy/desktop-shared/types';
import type {
  ExecutionState,
  ExecutionSummary,
} from '@canopy/execution-engine/types/pipeline';
import {
  ChatIcon,
  PipelineIcon,
  PlanModeIcon,
  RerunIcon,
  RetryIcon,
} from '@canopy/ui-shared/icons';
import { FileIcon as AppCatalogFileIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  canRetryExecution,
  canRerunExecution,
  hasRerunReplayData,
} from '@/lib/execution-actions';
import { WatcherManagementButton } from '@/components/watchers/WatcherManagementButton';
import { isPipelineExecutionActiveStatus } from '../utils';
import type { PipelineExecutionActions } from '../usePipelineExecutionActions';
import type { PipelineDetailDestination } from './pipelineDetailTypes';
import { Surface, Button } from '@canopy/ui-shared/components';
import { OrchestratorNamedControl } from '@canopy/ui-app/workflows';

export function PipelineExecutionActionBar({
  executionId,
  state,
  summary,
  actions,
  watchers,
  onNavigatedAway,
  onViewReport,
  leading,
}: {
  executionId: string;
  state: ExecutionState;
  summary?: ExecutionSummary;
  actions: PipelineExecutionActions;
  watchers: AppAdvisorWatcherSummary[];
  onNavigatedAway?: (destination: PipelineDetailDestination) => void;
  onViewReport?: () => void;
  leading?: ReactNode;
}): JSX.Element | null {
  const canPlanFollowUp =
    summary?.has_plan === true || state.plan_hash_after !== undefined;
  const canOpenTrackedPlan = Boolean(state.planId ?? summary?.planId);
  const canReportFollowUp = Boolean(
    state.report_outputs?.report_file || state.report_outputs?.report_json_file,
  );
  const canRetry = canRetryExecution(state);
  const canRerun = canRerunExecution(state) && hasRerunReplayData(state);
  const debugVisible = state.status === 'failure';
  const cancelVisible = isPipelineExecutionActiveStatus(state.status);
  const isRetrying = actions.retryingIds.has(executionId);
  const isRerunning = actions.rerunningIds.has(executionId);
  const isCancelling = actions.cancellingId === executionId;
  const chatFollowUpDisabled = actions.chatFollowUpInProgress;

  const hasFollowUpActions =
    canRetry ||
    canRerun ||
    debugVisible ||
    canPlanFollowUp ||
    canReportFollowUp ||
    cancelVisible;
  const hasWatcherIndicator = watchers.length > 0;
  if (!hasFollowUpActions && !hasWatcherIndicator && leading === undefined) {
    return null;
  }

  const content = (
    <>
      {hasWatcherIndicator && (
        <div className="mr-auto">
          <WatcherManagementButton
            watchers={watchers}
            modalTitle="Workflow watchers"
            modalEmptyMessage="No active watchers for this workflow."
            ariaLabel="Manage workflow watchers"
            dataTestId={`pipeline-detail-watchers-${executionId}`}
          />
        </div>
      )}
      {canRetry && (
        <Button
          variant="secondary"
          size="compact"
          data-testid={`pipeline-detail-retry-${executionId}`}
          onClick={() => void actions.retry(executionId)}
          disabled={isRetrying}
        >
          <RetryIcon size="sm" />
          {isRetrying ? 'Trying again…' : 'Try again'}
        </Button>
      )}
      {canRerun && (
        <Button
          size="compact"
          data-testid={`pipeline-detail-rerun-${executionId}`}
          onClick={() => void actions.rerun(executionId)}
          disabled={isRerunning}
        >
          <RerunIcon size="sm" />
          {isRerunning ? 'Starting over…' : 'Start over'}
        </Button>
      )}
      {debugVisible && (
        <OrchestratorNamedControl>
          {(name) => (
            <Button
              size="compact"
              data-testid={`pipeline-detail-debug-failure-${executionId}`}
              aria-label={`Debug failed workflow with ${name}`}
              onClick={() => {
                void actions.debugFailure(executionId).then((opened) => {
                  if (opened) onNavigatedAway?.('debug');
                });
              }}
              disabled={actions.debuggingFailureId !== null}
            >
              <ChatIcon size="sm" />
              {actions.debuggingFailureId === executionId
                ? 'Opening…'
                : 'Debug'}
            </Button>
          )}
        </OrchestratorNamedControl>
      )}
      {canPlanFollowUp && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-3xs font-medium fg-secondary">Plan</span>
          <Button
            size="compact"
            data-testid={`pipeline-detail-chat-follow-up-${executionId}`}
            disabled={chatFollowUpDisabled}
            onClick={() => {
              void actions.chatFollowUp(executionId).then((opened) => {
                if (opened) onNavigatedAway?.('chat');
              });
            }}
          >
            <ChatIcon size="sm" />
            Chat
          </Button>
          <Button
            size="compact"
            data-testid={`pipeline-detail-pipeline-follow-up-${executionId}`}
            onClick={() => {
              onNavigatedAway?.('pipeline-follow-up');
              void actions.pipelineFollowUp(executionId);
            }}
          >
            <PipelineIcon size="sm" />
            Workflow
          </Button>
          {canOpenTrackedPlan && (
            <Button
              size="compact"
              data-testid={`pipeline-detail-plan-${executionId}`}
              onClick={() => {
                void actions.openPlan(executionId).then((opened) => {
                  if (opened) onNavigatedAway?.('plan');
                });
              }}
            >
              <PlanModeIcon size="sm" />
              View plan
            </Button>
          )}
        </div>
      )}
      {canReportFollowUp && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-3xs font-medium fg-secondary">Report</span>
          <Button
            size="compact"
            data-testid={`pipeline-detail-report-chat-follow-up-${executionId}`}
            disabled={chatFollowUpDisabled}
            onClick={() => {
              void actions.reportChatFollowUp(executionId).then((opened) => {
                if (opened) onNavigatedAway?.('report-chat');
              });
            }}
          >
            Chat
          </Button>
          <Button
            size="compact"
            data-testid={`pipeline-detail-view-report-${executionId}`}
            onClick={() => {
              if (onViewReport !== undefined) {
                onViewReport();
                return;
              }
              onNavigatedAway?.('report');
              actions.openReport(executionId);
            }}
          >
            <AppCatalogFileIcon size="sm" aria-hidden="true" />
            View report
          </Button>
        </div>
      )}
      {cancelVisible && (
        <Button
          variant="ghost-destructive"
          size="compact"
          data-testid={`pipeline-detail-cancel-${executionId}`}
          onClick={() => void actions.cancel(executionId)}
          disabled={isCancelling}
        >
          {isCancelling ? 'Stopping…' : 'Stop'}
        </Button>
      )}
    </>
  );

  if (leading === undefined) {
    return (
      <Surface variant="section" boundary="bottom" className="shrink-0">
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-5 py-2">
          {content}
        </div>
      </Surface>
    );
  }
  return (
    <div
      className="flex shrink-0 items-stretch"
      data-testid="pipeline-detail-toolbar"
    >
      {leading}
      <Surface
        variant="section"
        boundary="bottom"
        className="min-w-0 flex min-h-0 flex-1 flex-col"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 py-2 pl-2 pr-3">
          {content}
        </div>
      </Surface>
    </div>
  );
}
