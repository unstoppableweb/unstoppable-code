'use client';

import { ListRow, ListRowStatic } from '@canopy/ui-shared/components';
import { useStore } from 'zustand';
import type { CostClient, CostNavigator } from '@canopy/app-core';
import type { PipelineRunCostStore } from '@canopy/app-state/cost';
import { costTokenCount } from '@canopy/protocol/cost-view';
import type {
  CostAttributedItem,
  CostModelRow,
  CostScopeRef,
  PipelineRunCostView as PipelineRunCostViewValue,
  PipelineRunStepCost,
} from '@canopy/protocol/cost-view';
import type { JSX, ReactNode } from 'react';
import {
  CostFreshness,
  CostLegend,
  CostObservedTotal,
  CostSplitBar,
  COST_BILLING_LABELS,
  COST_NOT_PRICED_LABEL,
  ProxyAccountCostList,
  ProxyAccountNames,
  COST_SOURCE_COLORS,
  costBarScale,
  costBillingBasesUsed,
  costSourceSegments,
  formatCostAmountIn,
  formatCostTotalIn,
  useCostCurrency,
} from '@canopy/ui-shared/components/cost';
import { formatTokenCount } from '@canopy/ui-shared/lib/format-usage';
import {
  CostDetailSection,
  CostBillingSection,
  CostValueRow,
  CostValueRows,
} from './cost-detail-parts';
import {
  CostUnavailableState,
  useCostInsightsEnabled,
} from './CostInsightsGate';
import { CostViewFrame, costRefreshFailureReason } from './CostViewFrame';
import { PIPELINE_RUN_COST_VIEW_SAMPLE } from './cost-view-samples';
import { usePipelineRunCostStore } from './use-cost-view-store';
import { AttributedCostRow } from './session-breakdown/AttributedCostRow';

const RUN_SOURCES = [
  'pipeline',
  'subagents',
  'delegations',
  'background',
] as const;

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function stepTokenCount(step: PipelineRunStepCost): number {
  return costTokenCount(step.totals.tokens);
}

function stepMetadata(step: PipelineRunStepCost): string {
  const parts: string[] = [];
  if (step.model !== undefined) parts.push(step.model);
  if (step.harness !== undefined) parts.push(step.harness);
  parts.push(`${formatTokenCount(stepTokenCount(step))} tokens`);
  if (step.attemptCount > 1) {
    parts.push(plural(step.attemptCount, 'attempt', 'attempts'));
  }
  // How the step was paid: a step resumed on AI Credits after a limit pause
  // reads "Subscription, AI Credits".
  const bases = costBillingBasesUsed(step.totals);
  if (bases.length > 0) {
    parts.push(bases.map((basis) => COST_BILLING_LABELS[basis]).join(', '));
  }
  return parts.join(' · ');
}

/**
 * A cost row with its bar: the label over its details and the bar, the
 * amount at the end. A `ListRow` when the host can open what it costs, a
 * `ListRowStatic` otherwise, so both read as the same row.
 */
function CostBarRow({
  label,
  metadata,
  extra,
  amount,
  bar,
  onOpen,
  ariaLabel,
  testId,
}: {
  readonly label: string;
  readonly metadata: string;
  readonly extra?: ReactNode;
  readonly amount: string;
  readonly bar: ReactNode;
  readonly onOpen?: () => void;
  readonly ariaLabel?: string;
  readonly testId: string;
}): JSX.Element {
  const description = (
    <span className="flex flex-col gap-1.5">
      <span className="truncate tabular-nums fg-tertiary">{metadata}</span>
      {extra}
      {bar}
    </span>
  );
  const trailing = <span className="fg-secondary">{amount}</span>;
  return onOpen !== undefined ? (
    <ListRow
      type="button"
      data-testid={testId}
      aria-label={ariaLabel}
      onClick={onOpen}
      description={description}
      trailing={trailing}
    >
      {label}
    </ListRow>
  ) : (
    <ListRowStatic
      data-testid={testId}
      description={description}
      trailing={trailing}
    >
      {label}
    </ListRowStatic>
  );
}

function StepCostRow({
  step,
  maxTotal,
  scope,
  navigator,
}: {
  readonly step: PipelineRunStepCost;
  readonly maxTotal: number;
  readonly scope: CostScopeRef;
  readonly navigator: CostNavigator;
}): JSX.Element {
  const currency = useCostCurrency();
  const segments = costSourceSegments(step.totals.bySource, RUN_SOURCES);
  const total = step.totals.usd;
  const metadata = stepMetadata(step);
  const amount = formatCostTotalIn(step.totals, currency);
  const proxyAccounts = step.proxyAccounts ?? [];
  const open = (): void => {
    navigator.openPipelineJob?.(scope, step.executionId, step.jobId);
  };
  const extra =
    proxyAccounts.length > 0 ? (
      <span className="flex min-w-0 fg-secondary">
        <ProxyAccountNames
          accounts={proxyAccounts}
          testId={`pipeline-run-cost-step-${step.jobId}-account`}
        />
      </span>
    ) : undefined;
  const bar = (
    <CostSplitBar
      segments={segments}
      label={`${step.label} cost`}
      scale={costBarScale(total, maxTotal)}
    />
  );
  // Account names stay out of the accessible name: session replay records
  // attributes, and the visible names are blocked from it.
  const accountsLabel =
    proxyAccounts.length === 0
      ? undefined
      : proxyAccounts.length === 1
        ? 'via account proxy'
        : `via account proxy, ${String(proxyAccounts.length)} accounts`;
  const ariaLabel = [step.label, metadata, accountsLabel, amount]
    .filter(Boolean)
    .join(', ');

  return (
    <CostBarRow
      label={step.label}
      metadata={metadata}
      extra={extra}
      amount={amount}
      bar={bar}
      onOpen={navigator.openPipelineJob !== undefined ? open : undefined}
      ariaLabel={ariaLabel}
      testId={`pipeline-run-cost-step-${step.jobId}`}
    />
  );
}

function AdvisorCostRow({
  view,
  maxTotal,
}: {
  readonly view: PipelineRunCostViewValue;
  readonly maxTotal: number;
}): JSX.Element | null {
  const currency = useCostCurrency();
  const advisor = view.advisor;
  if (advisor === undefined) return null;
  const amount =
    advisor.usd === 0 && advisor.notPricedCount > 0
      ? COST_NOT_PRICED_LABEL
      : formatCostAmountIn(advisor.usd, currency);
  const details =
    advisor.reportCount === 1
      ? 'Run report'
      : `${advisor.reportCount} run reports`;
  const segments = [
    {
      key: 'background',
      label: 'Workflow Advisor',
      value: advisor.usd,
      color: COST_SOURCE_COLORS.background,
    },
  ];
  return (
    <CostBarRow
      label="Workflow Advisor"
      metadata={details}
      amount={amount}
      bar={
        <CostSplitBar
          segments={segments}
          label="Workflow Advisor cost"
          scale={costBarScale(advisor.usd, maxTotal)}
        />
      }
      testId="pipeline-run-cost-advisor"
    />
  );
}

function ChildRunCostRow({
  child,
  maxTotal,
  scope,
  navigator,
}: {
  readonly child: PipelineRunCostViewValue['childRuns'][number];
  readonly maxTotal: number;
  readonly scope: CostScopeRef;
  readonly navigator: CostNavigator;
}): JSX.Element {
  const currency = useCostCurrency();
  const amount = formatCostTotalIn(
    {
      usd: child.usd,
      notPricedCount: child.notPricedCount ?? 0,
    },
    currency,
  );
  const metadata = plural(child.agentStepCount, 'agent step', 'agent steps');
  const bar = (
    <CostSplitBar
      segments={[
        {
          key: 'pipeline',
          label: 'Workflow steps',
          value: child.usd,
          color: COST_SOURCE_COLORS.pipeline,
        },
      ]}
      label={`${child.pipelineName} cost`}
      scale={costBarScale(child.usd, maxTotal)}
    />
  );
  const open = (): void => {
    navigator.openPipelineRun?.(scope, child.executionId);
  };

  return (
    <CostBarRow
      label={child.pipelineName}
      metadata={metadata}
      amount={amount}
      bar={bar}
      onOpen={navigator.openPipelineRun !== undefined ? open : undefined}
      ariaLabel={`${child.pipelineName}, ${metadata}, ${amount}`}
      testId={`pipeline-run-cost-child-${child.executionId}`}
    />
  );
}

function AttributedItems({
  title,
  items,
  testIdPrefix,
}: {
  readonly title: string;
  readonly items: readonly CostAttributedItem[];
  readonly testIdPrefix: string;
}): JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <CostDetailSection
      title={title}
      testId={`pipeline-run-cost-${testIdPrefix}`}
    >
      <ul className="flex flex-col">
        {items.map((item) => (
          <li key={item.id}>
            <AttributedCostRow
              item={item}
              testId={`pipeline-run-cost-item-${item.id}`}
            />
          </li>
        ))}
      </ul>
    </CostDetailSection>
  );
}

function ModelRows({
  rows,
}: {
  readonly rows: readonly CostModelRow[];
}): JSX.Element {
  const currency = useCostCurrency();
  return (
    <CostValueRows>
      {rows.map((row) => (
        <CostValueRow
          key={row.model}
          label={row.model}
          value={formatCostTotalIn(row, currency)}
        />
      ))}
    </CostValueRows>
  );
}

function NonAgentSteps({
  count,
}: {
  readonly count: number;
}): JSX.Element | null {
  if (count <= 0) return null;
  return (
    <p
      data-testid="pipeline-run-cost-non-agent"
      className="text-xs tabular-nums fg-tertiary"
    >
      {`${plural(count, 'other step', 'other steps')} ran no agent and cost nothing.`}
    </p>
  );
}

function PipelineRunCostContent({
  view,
  navigator,
  scope,
  sealed,
  updatedAt,
  refreshing,
  refreshProblemMessage,
  completedRefreshes,
  onRefresh,
  now,
}: {
  readonly view: PipelineRunCostViewValue;
  readonly navigator: CostNavigator;
  readonly scope: CostScopeRef;
  readonly sealed: boolean;
  readonly updatedAt: string | null;
  readonly refreshing: boolean;
  readonly refreshProblemMessage: string | null;
  readonly completedRefreshes: number;
  readonly onRefresh: () => void;
  readonly now?: number;
}): JSX.Element {
  const currency = useCostCurrency();
  // A nested run's steps are represented by its child run row.
  const runSteps = view.steps.filter(
    (step) => step.executionId === view.run.executionId,
  );
  const maxTotal = Math.max(
    0,
    ...runSteps.map((step) => step.totals.usd),
    view.advisor?.usd ?? 0,
    ...view.childRuns.map((child) => child.usd),
  );
  const sourceSegments = costSourceSegments(
    view.run.totals.bySource,
    RUN_SOURCES,
  );
  const sealedAt = view.sealedAt ?? updatedAt ?? view.updatedAt;
  const runStepCount = view.run.agentStepCount;

  return (
    <div
      data-testid="pipeline-run-cost-view"
      className="flex max-w-2xl flex-col gap-6"
    >
      <div className="flex items-center gap-2">
        <div
          data-testid="pipeline-run-cost-total"
          className="flex min-w-0 flex-1 items-baseline gap-1.5"
        >
          <CostObservedTotal
            amountLabel={formatCostTotalIn(view.run.totals, currency)}
            size="inline"
            testId="pipeline-run-cost-observed-total"
          />
          <span className="truncate text-xs fg-tertiary">
            · {plural(runStepCount, 'agent step', 'agent steps')}
          </span>
        </div>
        <CostFreshness
          updatedAt={sealed ? null : updatedAt}
          now={now}
          refreshing={!sealed && refreshing}
          failureReason={sealed ? null : refreshProblemMessage}
          sealedAt={sealed ? (sealedAt ?? undefined) : undefined}
          onRefresh={sealed ? undefined : onRefresh}
          completedRefreshes={completedRefreshes}
        />
      </div>
      <div className="flex flex-col gap-2">
        <CostSplitBar
          segments={sourceSegments}
          label="Run cost by source"
          size="summary"
        />
        <CostLegend segments={sourceSegments} showShare />
      </div>
      <div className="-mx-2 flex flex-col">
        {runSteps.map((step) => (
          <StepCostRow
            key={`${step.executionId}-${step.jobId}-${step.stepId}`}
            step={step}
            maxTotal={maxTotal}
            scope={scope}
            navigator={navigator}
          />
        ))}
        <AdvisorCostRow view={view} maxTotal={maxTotal} />
        {view.childRuns.map((child) => (
          <ChildRunCostRow
            key={child.executionId}
            child={child}
            maxTotal={maxTotal}
            scope={scope}
            navigator={navigator}
          />
        ))}
      </div>
      <AttributedItems
        title="Subagents"
        items={view.subagents}
        testIdPrefix="subagents"
      />
      <AttributedItems
        title="Delegations"
        items={view.delegations}
        testIdPrefix="delegations"
      />
      {view.nonAgentStepCount !== undefined ? (
        <NonAgentSteps count={view.nonAgentStepCount} />
      ) : null}
      <CostBillingSection
        totals={view.run.totals}
        label="Run cost by billing"
      />
      {view.byProxyAccount !== undefined && view.byProxyAccount.length > 0 ? (
        <CostDetailSection
          title="By account"
          testId="pipeline-run-cost-by-account"
        >
          <ProxyAccountCostList
            accounts={view.byProxyAccount}
            total={view.byProxyAccount.reduce(
              (total, account) => total + account.turnShare,
              0,
            )}
            noun="attempts"
            testId="pipeline-run-cost-account"
          />
        </CostDetailSection>
      ) : null}
      <CostDetailSection title="By model" testId="pipeline-run-cost-by-model">
        <ModelRows rows={view.byModel} />
      </CostDetailSection>
    </div>
  );
}

export interface PipelineRunCostViewProps {
  readonly client: CostClient;
  readonly navigator: CostNavigator;
  readonly scope: CostScopeRef;
  readonly executionId: string;
  readonly sealed?: boolean;
  readonly store?: PipelineRunCostStore;
  readonly now?: number;
}

/** A cost details view for an agent-bearing pipeline run. */
export function PipelineRunCostView(
  props: PipelineRunCostViewProps,
): JSX.Element {
  const enabled = useCostInsightsEnabled();
  if (!enabled) return <CostUnavailableState />;
  return <PipelineRunCostStoreView {...props} />;
}

function PipelineRunCostStoreView(
  props: PipelineRunCostViewProps,
): JSX.Element {
  const sealed = props.sealed ?? props.scope.kind === 'retained';
  if (props.store !== undefined) {
    return (
      <PipelineRunCostWithStore
        {...props}
        sealed={sealed}
        store={props.store}
      />
    );
  }
  return <PipelineRunCostWithManagedStore {...props} sealed={sealed} />;
}

interface PipelineStoreViewProps extends PipelineRunCostViewProps {
  readonly sealed: boolean;
  readonly store: PipelineRunCostStore;
}

function PipelineRunCostWithManagedStore(
  props: PipelineRunCostViewProps & { readonly sealed: boolean },
): JSX.Element {
  const store = usePipelineRunCostStore(
    props.client,
    props.scope,
    props.executionId,
  );
  return <PipelineRunCostWithStore {...props} store={store} />;
}

function PipelineRunCostWithStore({
  navigator,
  scope,
  sealed,
  now,
  store,
}: PipelineStoreViewProps): JSX.Element {
  const state = useStore(store, (current) => current);
  const retry = (): void => {
    void store.getState().load();
  };
  const onRefresh = (): void => {
    void store.getState().requestRefresh('manual');
  };

  return (
    <CostViewFrame
      value={state.value}
      status={state.status}
      problem={state.problem}
      onRetry={retry}
      loadingSample={PIPELINE_RUN_COST_VIEW_SAMPLE}
      testId="pipeline-run-cost-view"
    >
      {(view) => (
        <PipelineRunCostContent
          view={view}
          navigator={navigator}
          scope={scope}
          sealed={sealed}
          updatedAt={state.updatedAt}
          refreshing={state.refresh.status === 'refreshing'}
          refreshProblemMessage={costRefreshFailureReason(
            state.refresh.problem,
          )}
          completedRefreshes={state.refresh.completedManual}
          onRefresh={onRefresh}
          now={now}
        />
      )}
    </CostViewFrame>
  );
}
