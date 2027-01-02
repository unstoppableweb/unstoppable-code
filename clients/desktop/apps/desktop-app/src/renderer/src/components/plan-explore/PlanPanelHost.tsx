import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared';
import { PlanDiagramPanelView } from '@/components/plan-explore/PlanDiagramPanelView';
import { PlanPanelView } from '@/components/plan-explore/PlanPanelView';
import { useActivePlanRegistration } from '@/components/plan-explore/useActivePlanRegistration';
import {
  usePlanFileVisibilityLease,
  type PlanFileVisibilityRef,
} from '@/components/plan-explore/usePlanFileVisibilityLease';
import { usePlanViewData } from '@/components/plan-explore/usePlanViewData';
import {
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  EmptyState,
} from '@canopy/ui-shared/components';
import type { PlanPanelKind } from '@/lib/panels/plan-panel-identity';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';

export interface PlanPanelHostProps {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
  readonly panelId: string;
  readonly isActive: boolean;
  readonly isVisible: boolean;
}

interface PlanPanelStatusProps {
  readonly kind: PlanPanelKind;
  readonly testId: string;
  readonly label: string;
  readonly loading?: boolean;
}

function PlanPanelStatus({
  kind,
  testId,
  label,
  loading = false,
}: PlanPanelStatusProps): JSX.Element {
  return (
    <div
      data-testid={testId}
      data-plan-panel-kind={kind}
      className="flex min-h-0 flex-1"
    >
      {loading ? (
        <DelayedLoadingPlaceholder slowNote="Still loading the plan…">
          <CenteredLoadingSpinner />
        </DelayedLoadingPlaceholder>
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState title={label} tone="quiet" titleWeight="normal" />
        </div>
      )}
    </div>
  );
}

interface PlanPanelLoadErrorProps {
  readonly kind: PlanPanelKind;
  readonly onRetry: () => void;
}

function PlanPanelLoadError({
  kind,
  onRetry,
}: PlanPanelLoadErrorProps): JSX.Element {
  return (
    <div
      data-testid="plan-panel-load-error"
      data-plan-panel-kind={kind}
      className="flex min-h-0 flex-1 flex-col p-3"
    >
      <Notice
        errorSource="plan-panel-load"
        intent="destructive"
        actions={
          <NoticeButton
            variant="primary"
            data-testid="plan-panel-retry"
            onClick={onRetry}
          >
            Try again
          </NoticeButton>
        }
      >
        Couldn't load this plan.
      </Notice>
    </div>
  );
}

function usePlanPanelReadOnly(projectId: string): boolean {
  const workspaceReadOnly = useWorkspaceIsReadOnly();
  return workspaceReadOnly || isPairedComputerId(projectId);
}

function PlanPanelHostContent({
  kind,
  host,
}: {
  readonly kind: PlanPanelKind;
  readonly host: PlanPanelHostProps;
}): JSX.Element {
  const data = usePlanViewData(host, host.planId);
  const readOnly = usePlanPanelReadOnly(host.projectId);
  const { projectId, worktreeId, planId } = host;
  const editable = data.status === 'ready' && !readOnly;
  const planRef: PlanFileVisibilityRef | null = editable
    ? { projectId, worktreeId, planId }
    : null;
  usePlanFileVisibilityLease(planRef, host.isVisible);
  const markActive = useActivePlanRegistration(
    planRef,
    host.isActive && host.isVisible,
  );
  if (data.status === 'loading') {
    return (
      <PlanPanelStatus
        kind={kind}
        testId="plan-panel-loading"
        loading
        label="Plan"
      />
    );
  }
  if (data.status === 'missing') {
    return (
      <PlanPanelStatus
        kind={kind}
        testId="plan-panel-missing"
        label="This plan is no longer available"
      />
    );
  }
  if (data.status === 'error') {
    return <PlanPanelLoadError kind={kind} onRetry={data.retry} />;
  }
  if ('contentOmitted' in data.plan && data.plan.contentOmitted === true) {
    return (
      <PlanPanelStatus
        kind={kind}
        testId="plan-panel-too-large"
        label="Too large to show here. Open it on that computer."
      />
    );
  }
  return kind === 'plan' ? (
    <PlanPanelView
      plan={data.plan}
      readOnly={readOnly}
      isActive={host.isActive}
      isVisible={host.isVisible}
      onActivate={markActive}
    />
  ) : (
    <PlanDiagramPanelView
      plan={data.plan}
      readOnly={readOnly}
      isActive={host.isActive}
      isVisible={host.isVisible}
      onActivate={markActive}
    />
  );
}

export function PlanPanelHost(props: PlanPanelHostProps): JSX.Element {
  return <PlanPanelHostContent kind="plan" host={props} />;
}

export function PlanDiagramPanelHost(props: PlanPanelHostProps): JSX.Element {
  return <PlanPanelHostContent kind="plan-diagram" host={props} />;
}
