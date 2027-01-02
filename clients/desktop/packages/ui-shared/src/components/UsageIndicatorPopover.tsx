import {
  useId,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  formatCost,
  formatDuration,
  formatTokenCount,
} from '../lib/format-usage';
import { UsageActionRow, UsageExpandableRow } from './UsageIndicatorActions';
import { CONTEXT_SERIES_COLORS } from '../lib/usage-series-colors';
import { SegmentsBar, type BarSegment } from '../primitives/Progress';
import { SegmentedControl } from '../primitives/SegmentedControl';
import { COMPOSER_ROW_MENU_GAP, Menu } from '../primitives/Menu';
import { UsageMeter, formatUsagePercent } from './usage-indicator-meter';
import { ValueRow, ValueRows } from './settings/ValueRows';
import { useCostCurrency } from './cost/CostCurrencyContext';
import { formatCostCredits } from './cost/cost-format';
import type {
  UsageIndicatorUsage,
  UsageIndicatorResponse,
  UsageIndicatorContextBreakdown,
} from './UsageIndicator';

const EMPTY_USAGE_HINT = 'Usage appears after the first reply.';

function isEmptyUsage(usage: UsageIndicatorUsage): boolean {
  return (
    usage.numTurns === 0 &&
    usage.contextTokens === 0 &&
    usage.inputTokens === 0 &&
    usage.outputTokens === 0
  );
}

function ThresholdMeter({
  children,
  thresholdTokens,
  windowTokens,
}: {
  children: ReactNode;
  thresholdTokens: number | undefined;
  windowTokens: number;
}): JSX.Element {
  if (
    thresholdTokens === undefined ||
    windowTokens <= 0 ||
    thresholdTokens >= windowTokens
  ) {
    return <>{children}</>;
  }
  return (
    <div className="relative" data-testid="usage-indicator-long-context-mark">
      {children}
      <span
        aria-hidden="true"
        className="absolute -top-0.5 h-2.5 w-px bg-fg-primary"
        style={{ left: `${(thresholdTokens / windowTokens) * 100}%` }}
      />
    </div>
  );
}

function PopoverDivider(): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className="shrink-0 pb-[calc(0.25rem+var(--border-hairline))] pt-1"
    >
      <div className="h-[var(--border-hairline)] bg-line-quaternary" />
    </div>
  );
}

function contextCategoryColor(
  kind: UsageIndicatorContextBreakdown['categories'][number]['kind'],
  usedIndex: number,
): string {
  if (kind === 'used') {
    return (
      CONTEXT_SERIES_COLORS[usedIndex % CONTEXT_SERIES_COLORS.length] ??
      'var(--fg-secondary)'
    );
  }
  if (kind === 'buffer') return 'var(--fg-tertiary)';
  return 'var(--bg-muted)';
}

function formatContextShare(tokens: number, maxTokens: number): string {
  const share = maxTokens > 0 ? (tokens / maxTokens) * 100 : 0;
  if (share > 0 && share < 0.1) return '<0.1%';
  return `${share.toFixed(1)}%`;
}

function ContextBreakdownMeter({
  breakdown,
}: {
  breakdown: UsageIndicatorContextBreakdown;
}): JSX.Element {
  let usedIndex = -1;
  const segments: BarSegment[] = [];
  for (const category of breakdown.categories) {
    if (category.kind === 'used') usedIndex += 1;
    if (
      category.tokens > 0 &&
      category.kind !== 'free' &&
      category.kind !== 'deferred'
    ) {
      segments.push({
        key: category.name,
        value: category.tokens,
        color: contextCategoryColor(category.kind, usedIndex),
      });
    }
  }
  const filledTokens = segments.reduce((sum, part) => sum + part.value, 0);
  return (
    <SegmentsBar
      segments={segments}
      scale={breakdown.maxTokens > 0 ? filledTokens / breakdown.maxTokens : 1}
      label="Context window by category"
    />
  );
}

function ContextBreakdownList({
  breakdown,
}: {
  breakdown: UsageIndicatorContextBreakdown;
}): JSX.Element {
  let usedIndex = -1;
  return (
    <ValueRows dataTestId="usage-indicator-context-breakdown">
      {breakdown.categories.map((category) => {
        if (category.kind === 'used') usedIndex += 1;
        if (category.tokens <= 0 || category.kind === 'deferred') return null;
        return (
          <ValueRow
            key={category.name}
            swatch={contextCategoryColor(category.kind, usedIndex)}
            label={category.name}
            value={formatTokenCount(category.tokens)}
            share={formatContextShare(category.tokens, breakdown.maxTokens)}
          />
        );
      })}
    </ValueRows>
  );
}

type UsageDetailsView = 'context' | 'session';

const USAGE_DETAILS_VIEWS: readonly {
  readonly id: UsageDetailsView;
  readonly label: string;
}[] = [
  { id: 'context', label: 'Context' },
  { id: 'session', label: 'Session' },
];

function usageDetailsTabId(idPrefix: string, view: UsageDetailsView): string {
  return `${idPrefix}-tab-${view}`;
}

function usageDetailsPanelId(idPrefix: string, view: UsageDetailsView): string {
  return `${idPrefix}-panel-${view}`;
}

function UsageDetailsTabs({
  value,
  onChange,
  idPrefix,
}: {
  value: UsageDetailsView;
  onChange: (next: UsageDetailsView) => void;
  idPrefix: string;
}): JSX.Element {
  return (
    <SegmentedControl
      value={value}
      options={USAGE_DETAILS_VIEWS.map((view) => ({
        value: view.id,
        label: view.label,
        dataTestId: `usage-indicator-details-${view.id}`,
        id: usageDetailsTabId(idPrefix, view.id),
        controls: usageDetailsPanelId(idPrefix, view.id),
      }))}
      onChange={onChange}
      label="Usage details"
      semantics="tabs"
      width="fill"
      dataTestId="usage-indicator-details-switch"
    />
  );
}

const POPOVER_GAP = 8;

export default function UsagePopover({
  usage,
  modelLabel,
  percentage,
  isCodex,
  showContextWindow,
  responseUsage,
  accountUsage,
  onSeeDetails,
  contextBreakdown,
  costPreview,
  hideCost = false,
  contextWindowControl,
  longContextThresholdTokens,
  onClose,
  anchorRef,
  alignRef,
  returnFocusRef,
  popoverRef,
}: {
  usage: UsageIndicatorUsage;
  modelLabel: string;
  percentage: number;
  isCodex: boolean;
  showContextWindow: boolean;
  responseUsage?: UsageIndicatorResponse;
  accountUsage?: ReactNode;
  onSeeDetails?: () => void;
  contextBreakdown?: UsageIndicatorContextBreakdown;
  costPreview?: ReactNode;
  hideCost?: boolean;
  contextWindowControl?: ReactNode;
  longContextThresholdTokens?: number;
  onClose: () => void;
  anchorRef: RefObject<HTMLDivElement | null>;
  alignRef?: RefObject<HTMLElement | null>;
  returnFocusRef: RefObject<HTMLElement | null>;
  popoverRef: RefObject<HTMLDivElement | null>;
}): JSX.Element {
  const currency = useCostCurrency();
  const formatChatCost = (usd: number): string =>
    currency.kind === 'credits' && currency.creditsOnly
      ? formatCostCredits(usd, currency.usdPerCredit)
      : formatCost(usd);
  const showCost =
    !hideCost &&
    !responseUsage &&
    usage.totalCostUsd !== undefined &&
    (!isCodex || usage.totalCostUsd > 0);
  const showDuration =
    !responseUsage && !isCodex && usage.durationMs !== undefined;
  const showCacheWrite =
    !isCodex && usage.cacheCreationInputTokens !== undefined;

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsView, setDetailsView] = useState<UsageDetailsView>('context');
  const detailsId = useId();
  const hasFigures = !responseUsage && !isEmptyUsage(usage);
  const showFigures = hasFigures && (!showContextWindow || detailsOpen);
  const showSplit = detailsOpen && contextBreakdown !== undefined;
  const beforeFirstReply =
    !responseUsage && isEmptyUsage(usage) && !showContextWindow;
  const showEmptyContext = beforeFirstReply && usage.contextWindow > 0;
  const showEmptyHint = beforeFirstReply && usage.contextWindow <= 0;

  const hasCostPreview =
    !hideCost &&
    costPreview !== undefined &&
    costPreview !== null &&
    !responseUsage;
  const costRow = hasCostPreview ? costPreview : null;

  const sessionFigures = (
    <ValueRows dataTestId="usage-indicator-details">
      {showCost && !hasCostPreview ? (
        <ValueRow
          label="Cost"
          value={formatChatCost(usage.totalCostUsd ?? 0)}
        />
      ) : null}
      {showDuration && (
        <ValueRow
          label="Duration"
          value={formatDuration(usage.durationMs ?? 0)}
        />
      )}
      <ValueRow label="Turns" value={String(usage.numTurns)} />
      {modelLabel && (
        <ValueRow label="Model" value={modelLabel} numeric={false} />
      )}
      <ValueRow label="Input" value={formatTokenCount(usage.inputTokens)} />
      <ValueRow label="Output" value={formatTokenCount(usage.outputTokens)} />
      <ValueRow
        label="Cache read"
        value={formatTokenCount(usage.cacheReadInputTokens)}
      />
      {showCacheWrite && (
        <ValueRow
          label="Cache write"
          value={formatTokenCount(usage.cacheCreationInputTokens ?? 0)}
        />
      )}
    </ValueRows>
  );

  return (
    <Menu
      ref={popoverRef}
      open
      onOpenChange={(next): void => {
        if (!next) onClose();
      }}
      anchorRef={anchorRef}
      {...(alignRef ? { alignRef } : {})}
      returnFocusRef={returnFocusRef}
      placement="top-right"
      gap={alignRef ? COMPOSER_ROW_MENU_GAP : POPOVER_GAP}
      interaction="manual"
      {...(contextWindowControl && !responseUsage ? { trapFocus: true } : {})}
      openOnArrowKeys={false}
      role="dialog"
      aria-label="Usage"
      padding="readout"
      data-canopy-browser-native-overlay="true"
      data-testid="usage-indicator-popover"
      className="w-73 select-none overflow-y-auto"
    >
      <div className={`flex flex-col gap-3${onSeeDetails ? ' px-1' : ''}`}>
        {responseUsage && (
          <>
            <div className="flex flex-col gap-1">
              <span className="text-xs fg-primary">
                {responseUsage.title ?? 'Response tokens'}
              </span>
              <p
                className="text-xs fg-secondary"
                data-testid="usage-indicator-response-hint"
              >
                {responseUsage.message}
              </p>
            </div>
            {(modelLabel || responseUsage.usage) && (
              <ValueRows>
                {modelLabel && (
                  <ValueRow label="Model" value={modelLabel} numeric={false} />
                )}
                {responseUsage.usage && (
                  <>
                    <ValueRow
                      label="Input"
                      value={formatTokenCount(responseUsage.usage.inputTokens)}
                    />
                    <ValueRow
                      label="Output"
                      value={formatTokenCount(responseUsage.usage.outputTokens)}
                    />
                    {responseUsage.usage.reasoningTokens !== undefined && (
                      <ValueRow
                        label="Reasoning"
                        value={formatTokenCount(
                          responseUsage.usage.reasoningTokens,
                        )}
                      />
                    )}
                    {!hideCost &&
                      responseUsage.usage.estimatedCostUsd !== undefined && (
                        <ValueRow
                          label="Estimated cost"
                          value={formatChatCost(
                            responseUsage.usage.estimatedCostUsd,
                          )}
                        />
                      )}
                    {responseUsage.usage.cacheReadTokens !== undefined && (
                      <ValueRow
                        label="Cache read"
                        value={formatTokenCount(
                          responseUsage.usage.cacheReadTokens,
                        )}
                      />
                    )}
                    {responseUsage.usage.cacheWriteTokens !== undefined && (
                      <ValueRow
                        label="Cache write"
                        value={formatTokenCount(
                          responseUsage.usage.cacheWriteTokens,
                        )}
                      />
                    )}
                  </>
                )}
              </ValueRows>
            )}
            {responseUsage.context && (
              <div className="flex flex-col gap-1.5">
                <ValueRows>
                  <ValueRow
                    label="Reported context"
                    value={`${formatTokenCount(responseUsage.context.usedTokens)} / ${formatTokenCount(responseUsage.context.maxTokens)}`}
                  />
                </ValueRows>
                <UsageMeter
                  percentage={Math.min(
                    100,
                    (responseUsage.context.usedTokens /
                      responseUsage.context.maxTokens) *
                      100,
                  )}
                  label="Reported context used"
                />
              </div>
            )}
            <p className="text-xs fg-secondary">{responseUsage.note}</p>
          </>
        )}
        {showEmptyHint && (
          <p
            className="text-xs fg-secondary"
            data-testid="usage-indicator-empty-hint"
          >
            {EMPTY_USAGE_HINT}
          </p>
        )}
        {showEmptyContext && (
          <div
            data-testid="usage-indicator-context-empty"
            className="flex flex-col gap-1.5"
          >
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="whitespace-nowrap fg-primary">Context</span>
              <span className="whitespace-nowrap tabular-nums fg-secondary">
                {formatTokenCount(usage.contextTokens)}
              </span>
            </div>
            <ThresholdMeter
              thresholdTokens={longContextThresholdTokens}
              windowTokens={usage.contextWindow}
            >
              <UsageMeter percentage={0} label="Context window used" />
            </ThresholdMeter>
          </div>
        )}
        {showContextWindow && (
          <div className="flex flex-col gap-1.5">
            <UsageExpandableRow
              label="Context"
              value={`${formatTokenCount(usage.contextTokens)} / ${formatTokenCount(usage.contextWindow)} (${formatUsagePercent(percentage)})`}
              open={detailsOpen}
              onToggle={(): void => setDetailsOpen((value) => !value)}
              bodyId={detailsId}
              testId="usage-indicator-context"
            />
            <ThresholdMeter
              thresholdTokens={longContextThresholdTokens}
              windowTokens={contextBreakdown?.maxTokens ?? usage.contextWindow}
            >
              {contextBreakdown ? (
                <ContextBreakdownMeter breakdown={contextBreakdown} />
              ) : (
                <UsageMeter
                  percentage={percentage}
                  label="Context window used"
                />
              )}
            </ThresholdMeter>
          </div>
        )}
        {!showContextWindow && costRow}
        {(showSplit || showFigures) && (
          <div
            id={detailsId}
            data-testid="usage-indicator-expanded"
            className="flex flex-col gap-3"
          >
            {showSplit && showFigures && contextBreakdown ? (
              <>
                <UsageDetailsTabs
                  value={detailsView}
                  onChange={setDetailsView}
                  idPrefix={detailsId}
                />
                <div className="grid">
                  <div
                    role="tabpanel"
                    id={usageDetailsPanelId(detailsId, 'context')}
                    aria-labelledby={usageDetailsTabId(detailsId, 'context')}
                    data-usage-view="context"
                    aria-hidden={detailsView !== 'context'}
                    className={`col-start-1 row-start-1 transition-[opacity,translate,visibility] ease-out motion-reduce:transition-none ${
                      detailsView === 'context'
                        ? 'translate-x-0 opacity-100 duration-200'
                        : 'invisible -translate-x-1 opacity-0 duration-100'
                    }`}
                  >
                    <ContextBreakdownList breakdown={contextBreakdown} />
                  </div>
                  <div
                    role="tabpanel"
                    id={usageDetailsPanelId(detailsId, 'session')}
                    aria-labelledby={usageDetailsTabId(detailsId, 'session')}
                    data-usage-view="session"
                    aria-hidden={detailsView !== 'session'}
                    className={`col-start-1 row-start-1 transition-[opacity,translate,visibility] ease-out motion-reduce:transition-none ${
                      detailsView === 'session'
                        ? 'translate-x-0 opacity-100 duration-200'
                        : 'invisible translate-x-1 opacity-0 duration-100'
                    }`}
                  >
                    {sessionFigures}
                  </div>
                </div>
              </>
            ) : showSplit && contextBreakdown ? (
              <ContextBreakdownList breakdown={contextBreakdown} />
            ) : (
              showFigures && sessionFigures
            )}
          </div>
        )}
        {showContextWindow && costRow}
        {contextWindowControl && !responseUsage && (
          <>
            <PopoverDivider />
            {contextWindowControl}
          </>
        )}
        {accountUsage && (
          <>
            <PopoverDivider />
            {accountUsage}
          </>
        )}
        {onSeeDetails && (
          <div className="pt-1">
            <div
              aria-hidden="true"
              className="h-[var(--border-hairline)] shrink-0 bg-line-quaternary"
            />
            <div className="-mx-4 mb-[calc(var(--border-hairline)-0.75rem)] flex flex-col overflow-hidden rounded-b-[calc(var(--radius-lg)-var(--border-hairline))]">
              <UsageActionRow
                label="See detailed breakdown"
                onClick={onSeeDetails}
                testId="usage-indicator-see-details"
              />
            </div>
          </div>
        )}
      </div>
    </Menu>
  );
}
