'use client';

import type { JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { CostClient, CostNavigator } from '@canopy/app-core';
import type { CostScopeStore } from '@canopy/app-state/cost';
import type { CostScopeRef, CostScopeView } from '@canopy/protocol/cost-view';
import {
  ActivityCardGroup,
  ActivityCardItem,
  ActivityCardLinkAction,
  ActivityCardNote,
  ActivityCardShowMore,
  ActivityCardState,
  HeaderActionButton,
  OverlayScrollArea,
  StatusGlyph,
} from '@canopy/ui-shared/components';
import { PipelineIcon } from '@canopy/ui-shared/icons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  CostIcon,
  CostLegend,
  CostRow,
  CostSplitBar,
  costBarScale,
  costTotalsSegments,
  formatCostTotalIn,
  useCostCurrency,
} from '@canopy/ui-shared/components/cost';
import { useCostScopeStore } from './use-cost-view-store';
import { useCostInsightsEnabled } from './CostInsightsGate';
import { CostViewFrame, costProblemMessage } from './CostViewFrame';
import { COST_SCOPE_VIEW_SAMPLE } from './cost-view-samples';
import {
  costScopeScaleMax,
  hasUnattachedCost,
  sortCostChats,
  sortCostRuns,
} from './cost-scope-model';
import { withCostCoverage } from './cost-coverage';

export interface CostActivityPreviewProps {
  readonly client: CostClient;
  readonly navigator: CostNavigator;
  readonly scope: CostScopeRef;
  /**
   * Rows the rail shows before its list scrolls. The card lists every entry
   * and scrolls under its header, so it ignores this.
   */
  readonly maxRows?: number;
  readonly store?: CostScopeStore;
  readonly now?: number;
  /**
   * `card`: inside the Activity card, whose row already shows the total:
   * plain card rows (status, name, amount) under Chats / Workflow runs
   * labels, then a quiet row that opens the Cost panel. No split bars.
   */
  readonly layout?: 'rail' | 'card';
}

const COST_ACTIVITY_CARD_ROW_HEIGHT_PX = 34;

type CostCardEntry =
  | { readonly kind: 'chat'; readonly chat: CostScopeView['chats'][number] }
  | {
      readonly kind: 'run';
      readonly run: CostScopeView['pipelineRuns'][number];
    }
  | { readonly kind: 'unattached' };

/**
 * The Activity card's cost body: plain rows (status on the left, the amount
 * at the right end) under quiet Chats / Workflow runs labels, then one quiet
 * row that opens the Cost panel. No split bars: the card's row already
 * shows the total.
 */
function CostActivityCardBody({
  store,
  navigator,
  scope,
}: Omit<
  CostActivityPreviewProps,
  'client' | 'store' | 'layout' | 'now' | 'maxRows'
> & {
  readonly store: CostScopeStore;
}): JSX.Element {
  const currency = useCostCurrency();
  const { value, status, problem, load } = store(
    useShallow((state) => ({
      value: state.value,
      status: state.status,
      problem: state.problem,
      load: state.load,
    })),
  );
  if (value === null) {
    if (status === 'problem' && problem !== null) {
      const retryable = !(
        problem.kind === 'unavailable' && problem.reason === 'not_served'
      );
      return (
        <div data-testid="cost-activity-preview" className="flex flex-col">
          <ActivityCardItem
            label="Couldn't load cost."
            title={costProblemMessage(problem)}
            testId="cost-activity-preview-problem"
            actions={
              retryable ? (
                <ActivityCardLinkAction onClick={(): void => void load()}>
                  Try again
                </ActivityCardLinkAction>
              ) : undefined
            }
          />
        </div>
      );
    }
    return (
      <div data-testid="cost-activity-preview" className="flex flex-col">
        <ActivityCardNote testId="cost-activity-preview-loading">
          Loading cost…
        </ActivityCardNote>
      </div>
    );
  }
  const chats = sortCostChats(value.chats, 'cost', true);
  const runs = sortCostRuns(value.pipelineRuns, 'cost');
  const unattached = hasUnattachedCost(value.unattached)
    ? value.unattached
    : undefined;
  const entries: CostCardEntry[] = [
    ...chats.map((chat): CostCardEntry => ({ kind: 'chat', chat })),
    ...runs.map((run): CostCardEntry => ({ kind: 'run', run })),
    ...(unattached === undefined
      ? []
      : [{ kind: 'unattached' } satisfies CostCardEntry]),
  ];
  // The card lists every entry and scrolls under its header when long.
  // Name the groups only when chats and runs both show; a lone list needs no
  // label, and the unattached row is never filed under Workflow runs.
  const showGroups = chats.length > 0 && runs.length > 0;
  const firstRun = entries.findIndex((entry) => entry.kind === 'run');
  const openCostPanel = navigator.openCostPanel;
  return (
    <div data-testid="cost-activity-preview" className="flex flex-col">
      {entries.length === 0 ? (
        <ActivityCardNote testId="cost-empty">
          Costs appear after the first reply.
        </ActivityCardNote>
      ) : null}
      {showGroups ? <ActivityCardGroup>Chats</ActivityCardGroup> : null}
      {entries.map((entry, index) => {
        const group =
          showGroups && index === firstRun ? (
            <ActivityCardGroup>Workflow runs</ActivityCardGroup>
          ) : null;
        if (entry.kind === 'chat') {
          const { chat } = entry;
          const openSessionBreakdown = navigator.openSessionBreakdown;
          return (
            <ActivityCardItem
              key={`chat-${chat.chatId}`}
              icon={<StatusGlyph state={chat.running ? 'running' : 'done'} />}
              label={<span className={REPLAY_MASK_CLASS}>{chat.label}</span>}
              testId={`cost-chat-row-${chat.chatId}`}
              onClick={
                openSessionBreakdown === undefined
                  ? undefined
                  : (): void => openSessionBreakdown(scope, chat.chatId)
              }
            >
              <ActivityCardState>
                {withCostCoverage(
                  formatCostTotalIn(chat.totals, currency),
                  chat.coverageStart,
                )}
              </ActivityCardState>
            </ActivityCardItem>
          );
        }
        if (entry.kind === 'run') {
          const { run } = entry;
          const openPipelineRun = navigator.openPipelineRun;
          return (
            <div key={`run-${run.executionId}`} className="contents">
              {group}
              <ActivityCardItem
                icon={
                  run.status === 'running' ? (
                    <StatusGlyph state="running" />
                  ) : (
                    <PipelineIcon />
                  )
                }
                label={run.pipelineName}
                title={run.pipelineName}
                testId={`cost-run-row-${run.executionId}`}
                onClick={
                  openPipelineRun === undefined
                    ? undefined
                    : (): void => openPipelineRun(scope, run.executionId)
                }
              >
                <ActivityCardState>
                  {formatCostTotalIn(run.totals, currency)}
                </ActivityCardState>
              </ActivityCardItem>
            </div>
          );
        }
        return (
          <div key="unattached" className="contents">
            {group}
            <ActivityCardItem
              icon={<CostIcon />}
              label="Not tied to a chat"
              testId="cost-unattached-row"
            >
              {unattached === undefined ? null : (
                <ActivityCardState>
                  {formatCostTotalIn(unattached, currency)}
                </ActivityCardState>
              )}
            </ActivityCardItem>
          </div>
        );
      })}
      {openCostPanel === undefined ? null : (
        <ActivityCardShowMore
          testId="cost-open-panel"
          onClick={(): void => openCostPanel(scope)}
        >
          Open Cost panel
        </ActivityCardShowMore>
      )}
    </div>
  );
}

function CostActivityPreviewContent({
  store,
  navigator,
  scope,
  maxRows,
  layout = 'rail',
}: Omit<CostActivityPreviewProps, 'client' | 'store'> & {
  readonly store: CostScopeStore;
}): JSX.Element {
  if (layout === 'card') {
    return (
      <CostActivityCardBody store={store} navigator={navigator} scope={scope} />
    );
  }
  return (
    <CostActivityRailBody
      store={store}
      navigator={navigator}
      scope={scope}
      maxRows={maxRows}
    />
  );
}

function CostActivityRailBody({
  store,
  navigator,
  scope,
  maxRows,
}: Omit<CostActivityPreviewProps, 'client' | 'store' | 'layout'> & {
  readonly store: CostScopeStore;
}): JSX.Element {
  const currency = useCostCurrency();
  const { value, status, problem, load } = store(
    useShallow((state) => ({
      value: state.value,
      status: state.status,
      problem: state.problem,
      load: state.load,
    })),
  );

  return (
    <div data-testid="cost-activity-preview" className="flex flex-col gap-2">
      <CostViewFrame
        value={value}
        status={status}
        problem={problem}
        onRetry={() => void load()}
        loadingSample={COST_SCOPE_VIEW_SAMPLE}
        testId="cost-activity-preview"
      >
        {(view) => {
          const chats = sortCostChats(view.chats, 'cost', true);
          const runs = sortCostRuns(view.pipelineRuns, 'cost');
          const unattachedVisible = hasUnattachedCost(view.unattached);
          const scaleMax = costScopeScaleMax(chats, runs, view.unattached);
          const capRows =
            maxRows === undefined || !Number.isFinite(maxRows)
              ? 6
              : Math.max(0, maxRows);
          const capHeight = capRows * COST_ACTIVITY_CARD_ROW_HEIGHT_PX;
          const isEmpty =
            chats.length === 0 && runs.length === 0 && !unattachedVisible;
          return (
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-2 px-2">
                <CostSplitBar
                  segments={costTotalsSegments(view.totals, 'source')}
                  label="Cost in this entry"
                  size="summary"
                  testId="cost-activity-bar"
                />
                <CostLegend
                  segments={costTotalsSegments(view.totals, 'source')}
                  layout="inline"
                  testId="cost-activity-legend"
                />
              </div>
              {isEmpty ? (
                <p
                  data-testid="cost-empty"
                  className="px-2 text-xs fg-secondary"
                >
                  Costs appear after the first reply.
                </p>
              ) : null}
              {isEmpty ? null : (
                <div
                  data-testid="cost-activity-scroll-cap"
                  className="flex min-h-0 flex-col"
                  style={{ maxHeight: capHeight }}
                >
                  <OverlayScrollArea className="min-h-0 flex-1">
                    <div className="flex flex-col">
                      <div className="flex min-h-7 items-center gap-2 px-2 pt-1">
                        <span className="text-xs fg-secondary">
                          Chats{' '}
                          <span className="tabular-nums fg-tertiary">
                            {chats.length}
                          </span>
                        </span>
                      </div>
                      {chats.map((chat) => (
                        <CostRow
                          key={chat.chatId}
                          name={chat.label}
                          maskName
                          archived={chat.state === 'archived'}
                          running={chat.running}
                          amountLabel={withCostCoverage(
                            formatCostTotalIn(chat.totals, currency),
                            chat.coverageStart,
                          )}
                          segments={costTotalsSegments(chat.totals, 'source')}
                          scale={costBarScale(chat.totals.usd, scaleMax)}
                          density="card"
                          onOpen={
                            navigator.openSessionBreakdown === undefined
                              ? undefined
                              : (): void => {
                                  navigator.openSessionBreakdown?.(
                                    scope,
                                    chat.chatId,
                                  );
                                }
                          }
                          testId={`cost-chat-row-${chat.chatId}`}
                        />
                      ))}
                      {runs.length > 0 ? (
                        <div className="flex min-h-7 items-center gap-2 px-2 pt-1">
                          <span className="text-xs fg-secondary">
                            Workflow runs{' '}
                            <span className="tabular-nums fg-tertiary">
                              {runs.length}
                            </span>
                          </span>
                        </div>
                      ) : null}
                      {runs.map((run) => (
                        <CostRow
                          key={run.executionId}
                          name={run.pipelineName}
                          running={run.status === 'running'}
                          amountLabel={formatCostTotalIn(run.totals, currency)}
                          segments={costTotalsSegments(run.totals, 'source')}
                          scale={costBarScale(run.totals.usd, scaleMax)}
                          density="card"
                          onOpen={
                            navigator.openPipelineRun === undefined
                              ? undefined
                              : (): void => {
                                  navigator.openPipelineRun?.(
                                    scope,
                                    run.executionId,
                                  );
                                }
                          }
                          testId={`cost-run-row-${run.executionId}`}
                        />
                      ))}
                      {unattachedVisible && view.unattached !== undefined ? (
                        <CostRow
                          name="Not tied to a chat"
                          amountLabel={formatCostTotalIn(
                            view.unattached,
                            currency,
                          )}
                          segments={costTotalsSegments(
                            view.unattached,
                            'source',
                          )}
                          scale={costBarScale(view.unattached.usd, scaleMax)}
                          density="card"
                          muted
                          testId="cost-unattached-row"
                        />
                      ) : null}
                    </div>
                  </OverlayScrollArea>
                </div>
              )}
              {navigator.openCostPanel !== undefined ? (
                <div className="px-1">
                  <HeaderActionButton
                    tone="neutral"
                    data-testid="cost-open-panel"
                    onClick={() => navigator.openCostPanel?.(scope)}
                  >
                    Open Cost panel
                  </HeaderActionButton>
                </div>
              ) : null}
            </div>
          );
        }}
      </CostViewFrame>
    </div>
  );
}

function OwnedCostActivityPreview({
  client,
  ...props
}: Omit<CostActivityPreviewProps, 'store'>): JSX.Element {
  const store = useCostScopeStore(client, props.scope);
  return <CostActivityPreviewContent {...props} store={store} />;
}

export function CostActivityPreview(
  props: CostActivityPreviewProps,
): JSX.Element | null {
  const enabled = useCostInsightsEnabled();
  if (!enabled) return null;
  if (props.store !== undefined) {
    return <CostActivityPreviewContent {...props} store={props.store} />;
  }
  return <OwnedCostActivityPreview {...props} />;
}
