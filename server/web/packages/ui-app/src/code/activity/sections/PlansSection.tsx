'use client';

import { Badge } from '@canopy/ui-shared/primitives/Badge';
import { useState, type JSX } from 'react';
import type {
  RemoteControlPlan,
  RemoteControlPlanDetail,
} from '@canopy/protocol/remote-control/shell';
import { isCursorPlanExecutionUnavailable } from '@canopy/app-core/client';
import {
  ActivityCardNote,
  useInActivityCard,
  type ActionMenuItem,
  Stack,
  Button,
  Notice,
  PlanActionButtonRow,
  PlanCopyAction,
  PlanReviewStatusBadge,
  planCopyStateFromMarkdown,
  PlanProvenance,
  hasPlanProvenance,
  type PlanActionButtonRowItem,
} from '@canopy/ui-shared/components';
import { ChatIcon, DocumentIcon, PipelineIcon } from '@canopy/ui-shared/icons';
import {
  implementPlanActionLabel,
  resolvePlanDisplayStatus,
} from '@canopy/ui-shared/lib';
import { PlansEmptyMessage } from '../plans/PlansEmptyMessage';
import { SkippedPlansNotice } from '../plans/SkippedPlansNotice';
import { PlanCardPreview } from '../plans/PlanCardPreview';
import { Surface } from '@canopy/ui-shared/components';
import { PlanCardRow, PlansCardList } from '../plans/PlansCardList';

export interface PlansSectionProps {
  readonly plans: readonly RemoteControlPlan[];
  readonly onGetPlan?: (planId: string) => Promise<RemoteControlPlanDetail>;
  readonly onImplementPlan?: (plan: RemoteControlPlan) => void;
  /**
   * Hand the finished plan to a `plan_ready` pipeline (CAN-3019). Desktop
   * overrides this section body entirely, so this action is web-only today.
   */
  readonly onRunPlanPipeline?: (plan: RemoteControlPlan) => void;
  /**
   * Open the host's plan import. Without it the empty state only explains
   * where plans come from; no web host can import yet.
   */
  readonly onImportPlan?: () => void;
  /**
   * Stored plans the host's read left out because they couldn't be read
   * (CAN-6695). The Portal's plan list carries no count yet, so web hosts
   * leave it out until the Plans view reads core.plan.list.
   */
  readonly skippedPlans?: number;
}

/** A list summary's stored review, or the loaded detail's. */
function planReviewStatus(plan: RemoteControlPlan): string | undefined {
  return (
    plan.reviewStatus ??
    (plan.status === 'pending' ||
    plan.status === 'approved' ||
    plan.status === 'dismissed'
      ? plan.status
      : undefined)
  );
}

type PlanLoadState =
  | { status: 'idle' | 'loading' | 'failed' }
  | { status: 'loaded'; detail: RemoteControlPlanDetail };

/**
 * A listed plan with its body loaded on request: the plan to show (the
 * listed summary merged with the loaded detail), the load action when the
 * body is missing and the host can load it, and the load state.
 */
function usePlanDetail(
  listedPlan: RemoteControlPlan,
  onGetPlan: PlansSectionProps['onGetPlan'],
): {
  readonly plan: RemoteControlPlan;
  readonly load: (() => void) | undefined;
  readonly loadState: PlanLoadState;
} {
  const [loadState, setLoadState] = useState<PlanLoadState>({ status: 'idle' });
  const planId = listedPlan.localId;
  const plan: RemoteControlPlan =
    !listedPlan.content && loadState.status === 'loaded'
      ? {
          ...listedPlan,
          content: loadState.detail.content,
          source: loadState.detail.source ?? listedPlan.source,
          sourceFilePath:
            loadState.detail.sourceFilePath ?? listedPlan.sourceFilePath,
          latestRevisionNumber: loadState.detail.latestRevisionNumber,
          revisionNumber: loadState.detail.revisionNumber,
        }
      : listedPlan;
  const load =
    !plan.content &&
    onGetPlan !== undefined &&
    planId !== undefined &&
    loadState.status !== 'loading'
      ? (): void => {
          setLoadState({ status: 'loading' });
          void onGetPlan(planId).then(
            (detail): void => {
              setLoadState(
                detail.content
                  ? { status: 'loaded', detail }
                  : { status: 'failed' },
              );
            },
            (): void => setLoadState({ status: 'failed' }),
          );
        }
      : undefined;
  return { plan, load, loadState };
}

/** The key that remounts a plan's row or card when a new revision lists. */
function planRenderKey(plan: RemoteControlPlan): string {
  return JSON.stringify([
    plan.localId ?? plan.title,
    plan.latestRevisionNumber,
    plan.revisionNumber,
  ]);
}

/**
 * One plan in the Activity card. A click loads a plan not yet loaded;
 * Implement and Workflow are on the row's right-click menu once it is.
 */
function PlansCardPlanRow({
  plan: listedPlan,
  onGetPlan,
  onImplementPlan,
  onRunPlanPipeline,
}: PlansSectionProps & { readonly plan: RemoteControlPlan }): JSX.Element {
  const { plan, load } = usePlanDetail(listedPlan, onGetPlan);
  const id = plan.localId ?? plan.title;
  const revision = plan.revisionNumber ?? plan.latestRevisionNumber;
  const executable =
    plan.content !== undefined &&
    plan.content !== '' &&
    !isCursorPlanExecutionUnavailable(plan);
  const items: ActionMenuItem[] = [
    ...(executable && onImplementPlan !== undefined
      ? [
          {
            key: 'implement',
            label: implementPlanActionLabel(revision),
            icon: <ChatIcon size="sm" aria-hidden="true" />,
            testId: `activity-plan-send-${id}`,
            onSelect: (): void => onImplementPlan(plan),
          },
        ]
      : []),
    ...(executable && onRunPlanPipeline !== undefined
      ? [
          {
            key: 'workflow',
            label: 'Run workflow',
            icon: <PipelineIcon size="sm" aria-hidden="true" />,
            testId: `activity-plan-pipeline-${id}`,
            onSelect: (): void => onRunPlanPipeline(plan),
          },
        ]
      : []),
  ];
  return (
    <PlanCardRow
      title={plan.title}
      // The Portal projection carries no execution evidence, so web shows
      // the stored review only (never running or done).
      status={
        resolvePlanDisplayStatus({ reviewStatus: planReviewStatus(plan) }).kind
      }
      menuItems={items}
      testId={`activity-plan-row-${id}`}
      {...(load === undefined ? {} : { onOpen: load })}
    />
  );
}

/**
 * The section inside the Activity card: one row per plan, its review status
 * as the glyph.
 */
function PlansCardRows(props: PlansSectionProps): JSX.Element {
  const { plans } = props;
  if (plans.length === 0) {
    return (
      <div data-testid="activity-plans-empty">
        <SkippedPlansNotice count={props.skippedPlans} />
        <ActivityCardNote>No tracked plans yet.</ActivityCardNote>
      </div>
    );
  }
  return (
    <>
      <SkippedPlansNotice count={props.skippedPlans} />
      <PlansCardList
        shownPlans={plans}
        hiddenPlans={[]}
        renderRow={(plan): JSX.Element => (
          <PlansCardPlanRow key={planRenderKey(plan)} {...props} plan={plan} />
        )}
        testId="activity-plans"
      />
    </>
  );
}

function PlanCard({
  plan: listedPlan,
  onGetPlan,
  onImplementPlan,
  onRunPlanPipeline,
}: PlansSectionProps & { readonly plan: RemoteControlPlan }): JSX.Element {
  const { plan, load, loadState } = usePlanDetail(listedPlan, onGetPlan);
  // The revision the badge shows and Implement sends (see
  // `buildSendPlanCommand`), so the label names the body the agent receives.
  const revision = plan.revisionNumber ?? plan.latestRevisionNumber;
  // List summaries carry the stored review in `status`; loaded details also
  // supply `reviewStatus`. Both are projections of the same review enum.
  const reviewStatus = planReviewStatus(plan);
  const executionUnavailable = isCursorPlanExecutionUnavailable(plan);
  const actions: PlanActionButtonRowItem[] = [];
  if (plan.content && onImplementPlan && !executionUnavailable) {
    actions.push({
      label: implementPlanActionLabel(revision),
      icon: <ChatIcon size="sm" aria-hidden="true" />,
      onClick: (): void => onImplementPlan(plan),
      dataTestId: `activity-plan-send-${plan.localId ?? plan.title}`,
    });
  }
  // After Implement, behind the same `plan.content` gate Implement
  // uses: a pipeline receives the plan body, so an unloaded plan has nothing
  // to dispatch. The label must stay unique — `PlanActionButtonRow` keys on it.
  if (plan.content && onRunPlanPipeline && !executionUnavailable) {
    actions.push({
      label: 'Workflow',
      icon: <PipelineIcon size="sm" aria-hidden="true" />,
      onClick: (): void => onRunPlanPipeline(plan),
      dataTestId: `activity-plan-pipeline-${plan.localId ?? plan.title}`,
    });
  }
  // Copy plan is the shared action desktop's plan header and card use too
  // (CAN-5354); an unloaded plan keeps Copy visible beside Load.
  const copyAction = (
    <PlanCopyAction
      state={planCopyStateFromMarkdown(plan.content)}
      appearance="card"
      dataTestId={`activity-plan-copy-${plan.localId ?? plan.title}`}
    />
  );
  // Load stays visible while the body loads, disabled until it answers.
  if (load !== undefined || loadState.status === 'loading') {
    actions.push({
      label: 'Load',
      icon: <DocumentIcon size="sm" aria-hidden="true" />,
      disabled: load === undefined,
      onClick: (): void => load?.(),
    });
  }
  return (
    <Surface
      variant="subtle"
      interactive
      padding="compact"
      className="group/plan relative w-full"
      data-testid={`activity-plan-row-${plan.localId ?? plan.title}`}
    >
      <div className="flex flex-col gap-2 text-left">
        <PlanCardPreview
          title={plan.title}
          content={plan.content}
          bodyTestId={`activity-plan-body-${plan.localId ?? plan.title}`}
        />
        <div className="flex items-center gap-3 text-2xs fg-secondary">
          {typeof revision === 'number' && (
            <Badge
              data-testid={`activity-plan-revision-${plan.localId ?? plan.title}`}
            >
              Rev {revision}
            </Badge>
          )}
          {plan.status && plan.status !== reviewStatus && (
            <span className="shrink-0">{plan.status}</span>
          )}
          {/* The Portal projection carries no execution evidence, so web shows
            the stored review status only (never Implementing/Implemented). */}
          <PlanReviewStatusBadge
            className="shrink-0"
            status={resolvePlanDisplayStatus({ reviewStatus })}
            data-testid={`activity-plan-status-${plan.localId ?? plan.title}`}
          />
          {hasPlanProvenance(plan.source, plan.sourceFilePath) ? (
            <PlanProvenance
              source={plan.source}
              sourceFilePath={plan.sourceFilePath}
            />
          ) : (
            plan.source && (
              <span className="fg-secondary/60">{plan.source}</span>
            )
          )}
        </div>
        {(actions.length > 0 || copyAction) && (
          <PlanActionButtonRow items={actions} trailing={copyAction} />
        )}
        {!plan.content && loadState.status === 'failed' && (
          <Notice intent="neutral">Couldn’t load the plan. Try again.</Notice>
        )}
      </div>
    </Surface>
  );
}

export function PlansSection(props: PlansSectionProps): JSX.Element {
  const inCard = useInActivityCard();
  if (inCard) return <PlansCardRows {...props} />;
  if (props.plans.length === 0) {
    const { onImportPlan } = props;
    return (
      <Stack gap="inline" data-testid="activity-plans-empty">
        <SkippedPlansNotice count={props.skippedPlans} />
        <PlansEmptyMessage canImport={onImportPlan !== undefined} />
        {onImportPlan && (
          <Button
            className="self-start"
            variant="secondary"
            size="compact"
            data-testid="activity-plans-empty-import"
            onClick={onImportPlan}
          >
            Import plan
          </Button>
        )}
      </Stack>
    );
  }
  return (
    <div
      className="grid grid-cols-1 content-start max-h-76 overflow-y-auto gap-2"
      data-testid="activity-plans"
    >
      <SkippedPlansNotice count={props.skippedPlans} />
      {props.plans.map((plan) => (
        <PlanCard key={planRenderKey(plan)} {...props} plan={plan} />
      ))}
    </div>
  );
}
