'use client';

import { useRef, type JSX, type ReactNode } from 'react';
import { useStore } from 'zustand';
import type { CloudRunControlKeys } from '@canopy/app-state/cloud-pipeline-runs';
import type { CoreCoworkInvoker } from '@canopy/app-state/core-cowork';
import type { WorkerPipelineExecutionView } from '@canopy/protocol/canopy-core';
import { Badge, Button, DialogModal } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { pipelineRunStatusBadge } from '../../code/activity/pipeline/PipelineRunRows';
import { WORKFLOW_RUN_LOCATION_LABELS } from '../workflow-run-model';
import { CloudPipelineRunDetail } from './CloudPipelineRunDetail';
import { useCloudPipelineRunSession } from './useCloudPipelineRunSession';

export interface CloudPipelineRunDialogProps {
  readonly invoker: CoreCoworkInvoker;
  readonly executionId: string;
  readonly initialJobId?: string;
  readonly onClose: () => void;
  readonly onOpenRun?: (executionId: string) => void;
  readonly onView?: (view: WorkerPipelineExecutionView) => void;
  readonly onOpenPlan?: (planId: string) => void;
  readonly renderRunChat?: (view: WorkerPipelineExecutionView) => ReactNode;
  readonly controlKeys?: CloudRunControlKeys;
  readonly onOpenFeed?: () => void;
}

export function CloudPipelineRunDialog({
  invoker,
  executionId,
  initialJobId,
  onClose,
  onOpenRun,
  onView,
  onOpenPlan,
  renderRunChat,
  controlKeys,
  onOpenFeed,
}: CloudPipelineRunDialogProps): JSX.Element {
  const session = useCloudPipelineRunSession(
    invoker,
    executionId,
    onView,
    controlKeys,
  );
  const closeRef = useRef<HTMLButtonElement>(null);
  return (
    <DialogModal
      initialFocusRef={closeRef}
      inset="flush"
      onClose={onClose}
      maxWidth="full"
      maxHeight="100%"
      scrollableBody={false}
      showCloseButton={false}
      trapFocus
      closeOnEscape
      dataTestId="cloud-run-detail-dialog"
      title={
        session === null ? 'Workflow run' : <DialogTitle session={session} />
      }
      subtitle={`${WORKFLOW_RUN_LOCATION_LABELS.cloud} run`}
      topRightActions={
        <>
          {onOpenFeed !== undefined && (
            <Button
              variant="ghost"
              size="compact"
              data-testid="cloud-run-detail-feed"
              onClick={onOpenFeed}
            >
              Feed entries
            </Button>
          )}
          <Button
            ref={closeRef}
            variant="ghost"
            size="compact"
            data-testid="cloud-run-detail-close"
            onClick={onClose}
          >
            Close
          </Button>
        </>
      }
    >
      <CloudPipelineRunDetail
        session={session}
        initialJobId={initialJobId}
        layout="overlay"
        onOpenRun={onOpenRun}
        onOpenPlan={onOpenPlan}
        renderRunChat={renderRunChat}
      />
    </DialogModal>
  );
}

function DialogTitle({
  session,
}: {
  readonly session: NonNullable<ReturnType<typeof useCloudPipelineRunSession>>;
}): JSX.Element {
  const execution = useStore(session, (state) => state.view?.execution);
  if (execution === undefined) return <span>Workflow run</span>;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className={`truncate ${REPLAY_MASK_CLASS}`}>{execution.name}</span>
      <Badge
        {...pipelineRunStatusBadge(execution.status)}
        data-testid="cloud-run-detail-status"
      >
        {execution.status}
      </Badge>
    </span>
  );
}
