import { SplitWorkflowStepNumber } from '@canopy/ui-shared/components';
import { Stack, Divider, Heading, Surface } from '@canopy/ui-shared/components';
import { Button } from '@canopy/ui-shared/components';
import { useEffect, useMemo, type JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useGitHubStore, worktreeKey } from '@/stores/githubStore';
import { LoadingSpinner } from '../shared/loading/spinners/LoadingSpinner';
import { PageTitlebar } from '../shared/PageTitlebar';
import { Notice } from '@canopy/ui-shared/components';
import { SplitPlanReviewPanel } from '../activity/SplitPlanReviewPanel';
import { SplitProgressChecklist } from '../activity/SplitProgressChecklist';
import { SplitResultSummary } from '../activity/SplitResultSummary';
import { buildSplitProgressView } from '@/lib/split-progress';
import type {
  SplitPlan,
  SplitPrProgressEvent,
} from '@canopy/desktop-shared/types/github';

export interface SplitWorkflowViewProps {
  projectId: string;
  worktreeId: string;
}

type WorkflowStep = 'plan' | 'review' | 'execute' | 'finalize';

const STEP_ORDER: WorkflowStep[] = ['plan', 'review', 'execute', 'finalize'];
const STEP_LABELS: Record<WorkflowStep, string> = {
  plan: 'Plan',
  review: 'Review',
  execute: 'Execute',
  finalize: 'Done',
};

function StepRail({ active }: { active: WorkflowStep }): JSX.Element {
  const activeIndex = STEP_ORDER.indexOf(active);
  return (
    <Surface
      as="ol"
      variant="section"
      gap="item"
      direction="row"
      className="flex-wrap items-center"
    >
      {STEP_ORDER.map((step, index) => {
        const isActive = step === active;
        const isDone = index < activeIndex;
        return (
          <li
            key={step}
            data-testid={`split-workflow-step-${step}`}
            data-active={isActive ? 'true' : 'false'}
            className="flex items-center gap-3"
          >
            <span className="inline-flex items-center gap-2">
              <SplitWorkflowStepNumber
                active={isActive}
                done={isDone}
                number={index + 1}
              />
              <span
                className={`text-xs font-medium ${
                  isActive ? 'fg-primary' : 'fg-secondary'
                }`}
              >
                {STEP_LABELS[step]}
              </span>
            </span>
            {index < STEP_ORDER.length - 1 && (
              <Divider className=" w-6" aria-hidden />
            )}
          </li>
        );
      })}
    </Surface>
  );
}

export function SplitWorkflowView({
  projectId,
  worktreeId,
}: SplitWorkflowViewProps): JSX.Element {
  const key = worktreeKey(projectId, worktreeId);

  const {
    isPlanningSplit,
    isSplitting,
    splitPlan,
    splitProgress,
    splitResult,
    splitRefusal,
  } = useGitHubStore(
    useShallow((state) => ({
      isPlanningSplit: state.planningSplitPr.has(key),
      isSplitting: state.splittingPr.has(key),
      splitPlan: state.splitPrPlans[key],
      splitProgress: state.splitPrProgress[key],
      splitResult: state.splitPrResults[key],
      splitRefusal: state.splitPrRefusals[key],
    })),
  );

  const planSplitPr = useGitHubStore((state) => state.planSplitPr);
  const approveSplitWorkflow = useGitHubStore(
    (state) => state.approveSplitWorkflow,
  );
  const exitSplitWorkflow = useGitHubStore((state) => state.exitSplitWorkflow);
  const closeSplitWorkflowSession = useGitHubStore(
    (state) => state.closeSplitWorkflowSession,
  );
  const cancelSplitPr = useGitHubStore((state) => state.cancelSplitPr);
  const commitApprovedSplitPlan = useGitHubStore(
    (state) => state.commitApprovedSplitPlan,
  );

  const splitEvents = useMemo(
    (): SplitPrProgressEvent[] => splitProgress ?? [],
    [splitProgress],
  );
  const splitProgressView = useMemo(
    () => buildSplitProgressView(splitEvents, isSplitting),
    [splitEvents, isSplitting],
  );

  const completed =
    splitResult !== undefined && splitResult.status === 'completed';

  const refusalWhileLocked = !isPlanningSplit && splitRefusal !== undefined;
  useEffect(() => {
    if (refusalWhileLocked) {
      void exitSplitWorkflow(projectId, worktreeId);
    }
  }, [refusalWhileLocked, exitSplitWorkflow, projectId, worktreeId]);

  const activeStep: WorkflowStep = isSplitting
    ? 'execute'
    : completed
      ? 'finalize'
      : isPlanningSplit
        ? 'plan'
        : splitPlan !== undefined
          ? 'review'
          : 'plan';

  function handleApprove(edited: SplitPlan): void {
    if (splitPlan === undefined) return;
    commitApprovedSplitPlan(projectId, worktreeId, edited);
    void approveSplitWorkflow(
      projectId,
      worktreeId,
      edited,
      splitPlan.snapshot,
    );
  }

  return (
    <Surface
      as="section"
      variant="pane"
      extent="parent"
      data-testid="split-workflow-view"
      className="flex min-h-0 flex-1 flex-col"
    >
      <PageTitlebar height="content" divider>
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-s font-medium fg-primary">Split PR</span>
            <span className="text-xs fg-secondary">
              This worktree is locked while the split runs.
            </span>
          </div>
          <StepRail active={activeStep} />
        </div>
      </PageTitlebar>

      {activeStep === 'plan' && (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-5 py-6 text-center">
          {refusalWhileLocked ? (
            <div className="w-full max-w-md text-left">
              <Notice
                intent="attention"
                data-testid="split-workflow-refusal"
                detail="Returning to the worktree…"
              >
                <span className="whitespace-pre-wrap break-words">
                  {splitRefusal?.message}
                </span>
              </Notice>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 text-xs fg-secondary">
                <LoadingSpinner />
                <span>Analyzing PR diff…</span>
              </div>
              <Button
                size="compact"
                onClick={() => void exitSplitWorkflow(projectId, worktreeId)}
                data-testid="split-workflow-plan-cancel"
              >
                Cancel
              </Button>
            </>
          )}
        </div>
      )}

      {activeStep === 'review' && splitPlan !== undefined && (
        <SplitPlanReviewPanel
          projectId={projectId}
          worktreeId={worktreeId}
          planResponse={splitPlan}
          onApprove={handleApprove}
          onRegenerate={() => void planSplitPr(projectId, worktreeId)}
          onCancel={() => void exitSplitWorkflow(projectId, worktreeId)}
        />
      )}

      {activeStep === 'execute' && (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
          <SplitProgressChecklist view={splitProgressView} />
          <div className="flex flex-wrap gap-2">
            <Button
              size="compact"
              onClick={() => void cancelSplitPr(projectId, worktreeId)}
              data-testid="split-workflow-cancel"
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {activeStep === 'finalize' && (
        <div
          data-testid="split-workflow-finalize"
          className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-6"
        >
          <div className="flex flex-col mx-auto w-full min-w-0 max-w-5xl gap-4">
            <Stack gap="tight">
              <Heading level={2} variant="section" tone="success">
                Split complete
              </Heading>
              <p className="text-xs fg-secondary">
                The PR was split into an integration PR and its child PRs. The
                worktree now tracks the integration branch
                {splitResult !== undefined
                  ? ` (${splitResult.integrationBranch})`
                  : ''}
                .
              </p>
            </Stack>

            {splitResult !== undefined && (
              <Surface
                variant="subtle"
                corner="8"
                padding="compact"
                className="min-w-0"
              >
                <SplitResultSummary map={splitResult} />
              </Surface>
            )}

            {splitResult !== undefined && splitResult.children.length > 0 && (
              <p className="text-2xs fg-secondary">
                Child worktrees were created for the carved branches and appear
                in the sidebar.
              </p>
            )}

            <div className="flex justify-end">
              <Button
                variant="primary"
                size="compact"
                onClick={() => closeSplitWorkflowSession(projectId, worktreeId)}
                data-testid="split-workflow-done"
              >
                Done
              </Button>
            </div>
          </div>
        </div>
      )}
    </Surface>
  );
}
