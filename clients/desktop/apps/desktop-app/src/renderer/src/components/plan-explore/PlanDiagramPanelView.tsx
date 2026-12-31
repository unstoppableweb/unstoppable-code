import { Surface } from '@canopy/ui-shared/components';
import { memo, Suspense, useCallback, useRef, type JSX } from 'react';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import { useDiagramFind, type DiagramSearchHandle } from '@canopy/ui-app/find';
import { LoadingRegion, HeaderActionButton } from '@canopy/ui-shared';
import { LazyPlanVisualizerPanel } from '@/components/plan-explore/lazyPlanVisualizer';
import { usePlanComments } from '@/components/plan-explore/usePlanComments';
import { usePlanDiagramRevealRequest } from '@/components/plan-explore/usePlanDiagramRevealRequest';
import { useSharedPlanCommentPull } from '@/components/plan-explore/usePlanViewData';
import {} from '@canopy/ui-shared/components';
import {
  planDiagramPanelTitle,
  useIsPlanPanelOnScreen,
} from '@/lib/panels/plan-panel-identity';
import { openPlanPanel } from '@/lib/panels/plan-panel-open';
import { planViewKey } from '@/stores/planViewStore';

export interface PlanDiagramPanelViewProps {
  readonly plan: TrackedPlanData;
  readonly readOnly: boolean;
  readonly isActive: boolean;
  readonly isVisible: boolean;
  readonly onActivate: () => void;
}

export const PlanDiagramPanelView = memo(function PlanDiagramPanelView({
  plan,
  readOnly,
  isVisible,
  onActivate,
}: PlanDiagramPanelViewProps): JSX.Element {
  const { projectId, worktreeId, id: planId } = plan;
  const comments = usePlanComments(plan);
  useSharedPlanCommentPull(plan);
  const viewKey = planViewKey(projectId, worktreeId, planId);
  const revealRequest = usePlanDiagramRevealRequest(viewKey, true);
  const documentOnScreen = useIsPlanPanelOnScreen(
    `${projectId}/${worktreeId}`,
    'plan',
    planId,
  );
  const showDocument = useCallback((): void => {
    void openPlanPanel({ projectId, worktreeId }, planId, { intent: 'auto' });
  }, [projectId, worktreeId, planId]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const diagramRef = useRef<DiagramSearchHandle | null>(null);
  const find = useDiagramFind({
    enabled: isVisible,
    scopeKey: viewKey,
    title: planDiagramPanelTitle(plan),
    rootRef,
    handleRef: diagramRef,
  });

  return (
    <div
      ref={rootRef}
      data-testid="plan-diagram-panel-view"
      data-plan-id={planId}
      {...find.surfaceProps}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden outline-none"
      onPointerDownCapture={onActivate}
      onFocusCapture={onActivate}
    >
      {!documentOnScreen && (
        <Surface
          data-testid="plan-diagram-panel-top-row"
          variant="section"
          boundary="bottom"
          gap="inline"
          direction="row"
          padding="section-default"
          dragRegion={false}
          className="shrink-0 items-center justify-end"
        >
          <HeaderActionButton
            tone="neutral"
            data-testid="plan-diagram-show-document"
            onClick={showDocument}
          >
            Show document
          </HeaderActionButton>
        </Surface>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Suspense
          fallback={
            <LoadingRegion layout="fill" slowNote="Still loading diagram…" />
          }
        >
          <LazyPlanVisualizerPanel
            ref={diagramRef}
            plan={plan}
            onAddNodeComment={readOnly ? undefined : comments.addNodeComment}
            revealNodeRequest={revealRequest}
            onSearchContextChange={find.refresh}
          />
        </Suspense>
      </div>
    </div>
  );
});
