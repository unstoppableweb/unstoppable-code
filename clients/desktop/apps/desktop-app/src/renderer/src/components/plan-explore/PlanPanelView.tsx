import { ActionFailureBanner } from '@/components/shared/ActionFailureBanner';
import { planFailurePlace } from '@/stores/actionFailureStore';
import {
  memo,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import {
  useDiagramFind,
  useDomTextFind,
  type DiagramSearchHandle,
} from '@canopy/ui-app/find';
import {
  LoadingRegion,
  HeaderActionButton,
  RailTabBar,
  type RailTabBarTab,
} from '@canopy/ui-shared';
import { PlanDocumentPanel } from '@/components/plan-explore/PlanDocumentPanel';
import { PlanViewHeader } from '@/components/plan-explore/PlanViewHeader';
import {
  PlanVisualizer,
  preloadPlanVisualizer,
} from '@/components/plan-explore/lazyPlanVisualizer';
import {
  usePlanComments,
  type UsePlanComments,
} from '@/components/plan-explore/usePlanComments';
import { usePlanDiagramRevealRequest } from '@/components/plan-explore/usePlanDiagramRevealRequest';
import { usePlanFollowUpActions } from '@/components/plan-explore/usePlanFollowUpActions';
import { usePlanPanelCommentSubmit } from '@/components/plan-explore/usePlanPanelCommentSubmit';
import { useSharedPlanCommentPull } from '@/components/plan-explore/usePlanViewData';
import {} from '@canopy/ui-shared/components';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import {
  planDiagramPanelTitle,
  planPanelTitle,
  useIsPlanDiagramSplit,
  useIsPlanPanelOnScreen,
} from '@/lib/panels/plan-panel-identity';
import {
  revealPlanDiagram,
  revealPlanDiagramNode,
  revealWorktreeActivityPanel,
  revealWorktreeChatPanel,
  splitPlanDiagram,
} from '@/lib/panels/plan-panel-open';
import { useActivePlanStore } from '@/stores/activePlanStore';
import {
  planViewKey,
  usePlanViewStore,
  type PlanDiagramKind,
  type PlanViewInnerTab,
} from '@/stores/planViewStore';

export interface PlanPanelViewProps {
  readonly plan: TrackedPlanData;
  readonly readOnly: boolean;
  readonly isActive: boolean;
  readonly isVisible: boolean;
  readonly onActivate: () => void;
}

const PLAN_DOCUMENT_FIND_SELECTOR = '[data-testid="plan-explore-plan-panel"]';

const DOCUMENT_TAB: RailTabBarTab<PlanViewInnerTab> = {
  id: 'document',
  label: 'Document',
  dataTestId: 'plan-panel-tab-document',
};
const DOCUMENT_TABS: readonly RailTabBarTab<PlanViewInnerTab>[] = [
  DOCUMENT_TAB,
];
const DOCUMENT_AND_DIAGRAM_TABS: readonly RailTabBarTab<PlanViewInnerTab>[] = [
  DOCUMENT_TAB,
  { id: 'diagram', label: 'Diagram', dataTestId: 'plan-panel-tab-diagram' },
];

interface PlanPanelSplitActionProps {
  readonly split: boolean;
  readonly diagramOnScreen: boolean;
  readonly onSplit: () => void;
  readonly onShowDiagram: () => void;
}

function PlanPanelSplitAction({
  split,
  diagramOnScreen,
  onSplit,
  onShowDiagram,
}: PlanPanelSplitActionProps): JSX.Element | null {
  if (split && diagramOnScreen) {
    return null;
  }
  return split ? (
    <HeaderActionButton
      tone="neutral"
      data-testid="plan-panel-show-diagram"
      onClick={onShowDiagram}
    >
      Show diagram
    </HeaderActionButton>
  ) : (
    <HeaderActionButton
      tone="neutral"
      data-testid="plan-panel-split"
      tooltipLabel="Open diagram in its own panel"
      onClick={onSplit}
    >
      Split
    </HeaderActionButton>
  );
}

function useRecordViewedRevision(
  plan: Pick<TrackedPlanData, 'projectId' | 'worktreeId' | 'id'>,
  viewedRevision: number | null,
  readOnly: boolean,
): void {
  const { projectId, worktreeId, id: planId } = plan;
  useEffect(() => {
    if (readOnly) {
      return undefined;
    }
    const scope = { projectId, worktreeId };
    useActivePlanStore
      .getState()
      .setViewedRevision(scope, planId, viewedRevision);
    return (): void => {
      useActivePlanStore.getState().setViewedRevision(scope, planId, null);
    };
  }, [projectId, worktreeId, planId, viewedRevision, readOnly]);
}

function viewedPlanContent(
  plan: TrackedPlanData,
  viewedRevision: number | null,
): string {
  if (viewedRevision === null) {
    return plan.content;
  }
  return (
    plan.revisions.find(
      (revision) => revision.revisionNumber === viewedRevision,
    )?.content ?? plan.content
  );
}

interface PlanPanelActionsState {
  readonly selectTab: (tab: PlanViewInnerTab) => void;
  readonly split: () => void;
  readonly showDiagram: () => void;
  readonly revealDiagramNode: (kind: PlanDiagramKind, nodeId: string) => void;
  readonly revealChat: (chatId: string) => void;
  readonly revealRuns: () => void;
  readonly openExecution: (executionId: string) => void;
}

function usePlanPanelActions(plan: TrackedPlanData): PlanPanelActionsState {
  const { projectId, worktreeId, id: planId } = plan;
  return useMemo((): PlanPanelActionsState => {
    const scope = { projectId, worktreeId };
    const viewKey = planViewKey(projectId, worktreeId, planId);
    return {
      selectTab: (tab): void => {
        usePlanViewStore.getState().setInnerTab(viewKey, tab);
      },
      split: (): void => {
        void splitPlanDiagram(scope, planId);
      },
      showDiagram: (): void => {
        revealPlanDiagram(scope, planId);
      },
      revealDiagramNode: (kind, nodeId): void => {
        revealPlanDiagramNode(scope, planId, kind, nodeId);
      },
      revealChat: (chatId): void => {
        revealWorktreeChatPanel(scope, chatId);
      },
      revealRuns: (): void => {
        revealWorktreeActivityPanel(scope);
      },
      openExecution: (executionId): void => {
        void openPipelineExecutionFromUi({ executionId, owner: scope });
      },
    };
  }, [projectId, worktreeId, planId]);
}

interface PlanPanelBodyProps {
  readonly plan: TrackedPlanData;
  readonly tab: PlanViewInnerTab;
  readonly diagramRef: RefObject<DiagramSearchHandle | null>;
  readonly documentView: ReactNode;
  readonly onAddNodeComment: UsePlanComments['addNodeComment'];
  readonly onDiagramSearchContextChange: () => void;
}

function PlanPanelBody({
  plan,
  tab,
  diagramRef,
  documentView,
  onAddNodeComment,
  onDiagramSearchContextChange,
}: PlanPanelBodyProps): JSX.Element {
  const revealRequest = usePlanDiagramRevealRequest(
    planViewKey(plan.projectId, plan.worktreeId, plan.id),
    tab === 'diagram',
  );
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className={
          tab === 'document' ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden'
        }
      >
        {documentView}
      </div>
      {tab === 'diagram' && (
        <div
          data-testid="plan-panel-diagram-body"
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <Suspense
            fallback={
              <LoadingRegion layout="fill" slowNote="Still loading diagram…" />
            }
          >
            <PlanVisualizer
              ref={diagramRef}
              plan={plan}
              onAddNodeComment={onAddNodeComment}
              revealNodeRequest={revealRequest}
              onSearchContextChange={onDiagramSearchContextChange}
            />
          </Suspense>
        </div>
      )}
    </div>
  );
}

export const PlanPanelView = memo(function PlanPanelView({
  plan,
  readOnly,
  isVisible,
  onActivate,
}: PlanPanelViewProps): JSX.Element {
  const { projectId, worktreeId, id: planId } = plan;
  const viewKey = planViewKey(projectId, worktreeId, planId);
  const [viewedRevision, setViewedRevision] = useState<number | null>(null);
  const viewedOlderRevision =
    viewedRevision === plan.latestRevisionNumber ? null : viewedRevision;
  useRecordViewedRevision(plan, viewedOlderRevision, readOnly);
  const comments = usePlanComments(plan);
  const submitComments = usePlanPanelCommentSubmit(
    plan,
    comments.submit,
    viewedOlderRevision,
  );
  useSharedPlanCommentPull(plan);
  const actions = usePlanPanelActions(plan);
  const followUps = usePlanFollowUpActions(plan, {
    viewedRevision,
    onImplemented: actions.revealChat,
    onPipelineStarted: actions.revealRuns,
  });
  const worktreeKey = `${projectId}/${worktreeId}`;
  const split = useIsPlanDiagramSplit(worktreeKey, planId);
  const diagramOnScreen = useIsPlanPanelOnScreen(
    worktreeKey,
    'plan-diagram',
    planId,
  );
  const innerTab = usePlanViewStore(
    (state) => state.entries[viewKey]?.innerTab ?? 'document',
  );
  const combined = !readOnly && !split;
  const tab: PlanViewInnerTab = combined ? innerTab : 'document';
  useEffect(() => {
    if (combined) void preloadPlanVisualizer();
  }, [combined]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const diagramRef = useRef<DiagramSearchHandle | null>(null);
  const planFind = useDomTextFind({
    mode: 'plan',
    enabled: isVisible && tab === 'document',
    scopeKey: viewKey,
    title: planPanelTitle(plan),
    rootRef,
    contentSelector: PLAN_DOCUMENT_FIND_SELECTOR,
    visibleOnly: true,
  });
  const diagramFind = useDiagramFind({
    enabled: isVisible && combined && tab === 'diagram',
    scopeKey: viewKey,
    title: planDiagramPanelTitle(plan),
    rootRef,
    handleRef: diagramRef,
  });

  const locked = readOnly || viewedRevision !== null;
  const documentView = (
    <PlanDocumentPanel
      plan={plan}
      displayContent={viewedPlanContent(plan, viewedRevision)}
      readOnly={locked}
      threads={comments.threads}
      stagedCount={comments.stagedCount}
      addDocumentComment={comments.addDocumentComment}
      addReply={comments.addReply}
      editStagedComment={comments.editStagedComment}
      deleteStagedComment={comments.deleteStagedComment}
      toggleResolved={comments.toggleResolved}
      onSubmit={readOnly ? undefined : submitComments}
      onRevealDiagramNode={readOnly ? undefined : actions.revealDiagramNode}
    />
  );

  return (
    <div
      ref={rootRef}
      data-testid="plan-panel-view"
      data-plan-id={planId}
      data-plan-inner-tab={tab}
      {...planFind.surfaceProps}
      {...diagramFind.surfaceProps}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden outline-none"
      onPointerDownCapture={onActivate}
      onFocusCapture={onActivate}
    >
      <style>{planFind.highlightStyle}</style>
      <PlanViewHeader
        plan={plan}
        actions={followUps}
        viewedRevision={viewedRevision}
        onViewedRevisionChange={setViewedRevision}
        readOnly={readOnly}
        testIdPrefix="plan-panel"
        responsive
        onOpenExecution={actions.openExecution}
        onOpenChat={actions.revealChat}
      />
      <RailTabBar
        tabs={combined ? DOCUMENT_AND_DIAGRAM_TABS : DOCUMENT_TABS}
        activeTab={tab}
        onTabChange={actions.selectTab}
        actions={
          readOnly ? undefined : (
            <PlanPanelSplitAction
              split={split}
              diagramOnScreen={diagramOnScreen}
              onSplit={actions.split}
              onShowDiagram={actions.showDiagram}
            />
          )
        }
      />
      <ActionFailureBanner
        place={planFailurePlace(planId)}
        shown={isVisible}
        inset="bar"
      />
      <PlanPanelBody
        plan={plan}
        tab={tab}
        diagramRef={diagramRef}
        documentView={documentView}
        onAddNodeComment={comments.addNodeComment}
        onDiagramSearchContextChange={diagramFind.refresh}
      />
    </div>
  );
});
