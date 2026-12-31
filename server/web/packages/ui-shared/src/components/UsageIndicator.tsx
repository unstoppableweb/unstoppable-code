import {
  parseOpenCodeReportedUsage,
  type OpenCodeReportedUsage,
  type ReportedTurnUsage,
} from '@canopy/protocol/remote-control/shell';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  lazy,
  Suspense,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import { getDocument } from '../lib/window-registry';
import { AI_CREDITS_LABEL } from './aiCreditsLabel';
import { formatCost, formatUsageResetWhen } from '../lib/format-usage';
import { ProgressRing, type ProgressTone } from '../primitives/Progress';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { InlineMeasuredSkeleton } from '../primitives/Skeleton';
import { ControlButton, Button } from '../primitives/Button';
import { BusyLabel } from '../primitives/BusyLabel';
import { Notice } from '../primitives/Notice';
import { Tooltip } from '../primitives/Tooltip';
import { PinFilledIcon, PinIcon } from '../icons/AppIcons';

import { DisclosureChevron, DisclosureToggle } from '../primitives/Disclosure';
import {
  UsageMeter,
  formatUsageLeft,
  formatUsagePercent,
} from './usage-indicator-meter';
export { USAGE_TOUCH_FLOOR_CLASS } from './usage-indicator-meter';
import {
  UsageTextAction,
  USAGE_DISCLOSURE_INK_CLASS,
} from './UsageIndicatorActions';
export {
  UsageActionRow,
  UsageExpandableRow,
  UsageSectionHeader,
  UsageTextAction,
  USAGE_DISCLOSURE_ROW_CLASS,
  USAGE_DISCLOSURE_INK_CLASS,
} from './UsageIndicatorActions';

const UsagePopover = lazy(() => import('./UsageIndicatorPopover'));

export interface UsageIndicatorResponse {
  title?: string;
  context?: { usedTokens: number; maxTokens: number };
  message: string;
  note: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    estimatedCostUsd?: number;
  };
}

export function createOpenCodeUsageResponse(
  value: OpenCodeReportedUsage | null | undefined,
): UsageIndicatorResponse {
  const report = parseOpenCodeReportedUsage(value);
  return {
    title: 'Turn usage',
    message: report?.turn
      ? 'Latest reported turn. Input excludes cached tokens.'
      : 'OpenCode has not reported token usage for this turn.',
    note: 'Account limits and billed charges are unavailable.',
    usage: report?.turn,
    context: report?.context,
  };
}

const CREDIT_COUNT_FORMAT = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 2,
});
const SMALL_CREDIT_COUNT_FORMAT = new Intl.NumberFormat('en-US', {
  maximumSignificantDigits: 2,
});

export function formatCreditCount(credits: number): string {
  return credits > 0 && credits < 0.005
    ? SMALL_CREDIT_COUNT_FORMAT.format(credits)
    : CREDIT_COUNT_FORMAT.format(credits);
}

export function formatCreditsLeft(credits: number): string {
  return `${formatCreditCount(credits)} ${
    credits === 1 ? 'credit' : 'credits'
  } left`;
}

export function formatAiCreditsCount(credits: number): string {
  return `${formatCreditCount(credits)} ${AI_CREDITS_LABEL}`;
}

function CreditBalanceRow({
  balance,
}: {
  balance: UsageIndicatorCreditBalance;
}): JSX.Element {
  const label = AI_CREDITS_LABEL;
  const pending = balance.credits === null;
  return (
    <section
      data-testid="usage-indicator-account"
      aria-label={`${label} balance`}
      aria-busy={pending ? true : undefined}
      className="flex items-baseline justify-between gap-3 text-xs"
    >
      <span className="fg-primary">{label}</span>
      <span className="flex shrink-0 items-baseline gap-3">
        <span className="fg-secondary">
          <CreditBalanceFigure
            testId="usage-indicator-account-credit-balance"
            text={
              balance.credits === null
                ? null
                : formatCreditCount(balance.credits)
            }
          />
        </span>
        {balance.onManage && (
          <UsageTextAction
            label="Manage"
            onClick={balance.onManage}
            ariaLabel="Manage AI Credits"
          />
        )}
      </span>
    </section>
  );
}

export interface UsageIndicatorCreditBalance {
  readonly credits: number | null;
  readonly onManage?: () => void;
  readonly libraryAccess?: ModelLibraryAccess;
}

function isShowableCreditBalance(
  balance: UsageIndicatorCreditBalance | undefined,
): balance is UsageIndicatorCreditBalance {
  if (balance === undefined) return false;
  const { credits } = balance;
  return credits === null || (Number.isFinite(credits) && credits >= 0);
}

function CreditBalanceFigure({
  text,
  testId,
}: {
  text: string | null;
  testId: string;
}): JSX.Element {
  const figureRef = useRef<HTMLSpanElement>(null);
  const [figureWidth, setFigureWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (text === null || figureRef.current === null) return;
    const width = figureRef.current.getBoundingClientRect().width;
    if (width > 0) setFigureWidth(width);
  }, [text]);
  if (text === null) {
    return (
      <span
        data-testid={testId}
        data-pending="true"
        className="flex min-w-0 items-center"
      >
        <InlineMeasuredSkeleton
          className={figureWidth === null ? 'w-20' : undefined}
          style={figureWidth === null ? undefined : { width: figureWidth }}
        >
          <span className="block truncate whitespace-nowrap tabular-nums">
            0,000,000
          </span>
        </InlineMeasuredSkeleton>
      </span>
    );
  }
  return (
    <span
      ref={figureRef}
      data-testid={testId}
      className="min-w-0 truncate whitespace-nowrap tabular-nums"
    >
      {text}
    </span>
  );
}

export interface UsageStatusAction {
  readonly label: string;
  readonly busy: boolean;
  readonly run: () => void;
}

export interface UsageIndicatorAccountSummaryProps {
  providerLabel: string;
  account?: string;
  plan?: string;
  status?: string;
  limits: Array<{
    id: string;
    label: string;
    usedPercent?: number;
    unlimited?: boolean;
    resetsAt?: string | number;
    usedUsd?: number;
    remainingUsd?: number;
    totalUsd?: number;
    remainingCredits?: number;
  }>;
  onRetry?: () => void | Promise<void>;
  statusAction?: UsageStatusAction;
  onManage?: () => void;
  detail?: string;
  icon?: ReactNode;
  disclosure?: UsageIndicatorAccountDisclosure;
  pin?: UsageIndicatorAccountPin;
}

export interface UsageIndicatorAccountPin {
  readonly pinned: boolean;
  readonly unavailableReason?: string;
  readonly busy?: boolean;
  readonly onToggle: () => void;
  readonly problem?: { readonly title: string; readonly body: string };
}

function accountPinLabel(pin: UsageIndicatorAccountPin): string {
  if (pin.pinned) return 'Pinned to this chat. Click to unpin';
  if (pin.unavailableReason !== undefined) return "Can't pin this account";
  return 'Pin to this chat';
}

function AccountPinButton({
  pin,
  name,
}: {
  pin: UsageIndicatorAccountPin;
  name: string;
}): JSX.Element {
  const accountId = useId();
  const label = accountPinLabel(pin);
  const inert = pin.busy === true || pin.unavailableReason !== undefined;
  return (
    <>
      <Tooltip label={label}>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={label}
          aria-describedby={accountId}
          aria-pressed={pin.pinned}
          aria-busy={pin.busy || undefined}
          aria-disabled={inert || undefined}
          onClick={inert ? undefined : pin.onToggle}
          data-testid="usage-indicator-account-pin"
          className="relative z-10 shrink-0"
        >
          {pin.pinned ? (
            <PinFilledIcon size="sm" aria-hidden="true" />
          ) : (
            <PinIcon size="sm" aria-hidden="true" />
          )}
        </Button>
      </Tooltip>
      <span id={accountId} className={`sr-only ${REPLAY_BLOCK_CLASS}`}>
        {name}
      </span>
    </>
  );
}

export interface UsageIndicatorAccountDisclosure {
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly leadLimitId?: string;
}

type UsageIndicatorAccountLimit =
  UsageIndicatorAccountSummaryProps['limits'][number];

function orderAccountLimits(
  limits: readonly UsageIndicatorAccountLimit[],
  leadLimitId: string | undefined,
): readonly UsageIndicatorAccountLimit[] {
  const lead = limits.find((limit) => limit.id === leadLimitId) ?? limits[0];
  if (lead === undefined) return limits;
  return [lead, ...limits.filter((limit) => limit !== lead)];
}

export function UsageIndicatorAccountLimitRow({
  limit,
  showRemaining = false,
}: {
  limit: UsageIndicatorAccountLimit;
  showRemaining?: boolean;
}): JSX.Element {
  const resetWhen = formatUsageResetWhen(limit.resetsAt);
  const formatPercent = showRemaining ? formatUsageLeft : formatUsagePercent;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="min-w-0 truncate fg-primary">{limit.label}</span>
        <span className="flex shrink-0 items-baseline gap-2 tabular-nums">
          {resetWhen && (
            <span className="fg-secondary">
              <span className="sr-only">Resets </span>
              <span className="inline-block first-letter:uppercase">
                {resetWhen}
              </span>
            </span>
          )}
          {(limit.unlimited || limit.usedPercent !== undefined) && (
            <span className="fg-secondary">
              {limit.unlimited
                ? 'Unlimited'
                : limit.usedPercent !== undefined
                  ? formatPercent(limit.usedPercent)
                  : null}
            </span>
          )}
        </span>
      </div>
      {!limit.unlimited && limit.usedPercent !== undefined && (
        <UsageMeter
          percentage={limit.usedPercent}
          label={`${limit.label} ${showRemaining ? 'remaining' : 'used'}`}
          showRemaining={showRemaining}
        />
      )}
      {limit.remainingCredits !== undefined && (
        <div className="text-xs tabular-nums fg-secondary">
          {formatCreditsLeft(limit.remainingCredits)}
        </div>
      )}
      {(limit.usedUsd !== undefined || limit.remainingUsd !== undefined) && (
        <div className="text-xs tabular-nums fg-secondary">
          {limit.usedUsd !== undefined && `Spent ${formatCost(limit.usedUsd)}`}
          {limit.usedUsd !== undefined &&
            limit.remainingUsd !== undefined &&
            ' · '}
          {limit.remainingUsd !== undefined &&
            `${formatCost(limit.remainingUsd)}${
              limit.totalUsd !== undefined
                ? ` of ${formatCost(limit.totalUsd)}`
                : ''
            } left`}
        </div>
      )}
    </div>
  );
}

function AccountCardHeader({
  icon,
  plan,
  account,
  detail,
  quiet,
  mini,
  open,
}: {
  icon: ReactNode;
  plan: string;
  account: string | undefined;
  detail: string;
  quiet: string;
  mini?: ReactNode;
  open?: boolean;
}): JSX.Element {
  return (
    <>
      <span className="flex items-center gap-3">
        <span
          data-testid="usage-indicator-account-label"
          className="min-w-0 flex-1 truncate fg-primary"
        >
          {account ? (
            <span className={REPLAY_BLOCK_CLASS} title={account}>
              {account}
            </span>
          ) : (
            plan
          )}
        </span>
        {(mini || open !== undefined) && (
          <span className={`flex shrink-0 items-center gap-2 ${quiet}`}>
            {mini}
            {open !== undefined && (
              <DisclosureChevron direction={open ? 'up' : 'down'} animated />
            )}
          </span>
        )}
      </span>
      <span className="flex items-center justify-between gap-3 text-2xs">
        <span className="flex min-w-0 items-center gap-1.5">
          {icon && (
            <span aria-hidden="true" className="flex shrink-0 fg-tertiary">
              {icon}
            </span>
          )}
          <span
            data-testid="usage-indicator-plan"
            className={`min-w-0 truncate ${quiet}`}
          >
            {account ? plan : null}
          </span>
        </span>
        <span
          data-testid="usage-indicator-account-detail"
          className={`shrink-0 whitespace-nowrap ${quiet}`}
        >
          {detail}
        </span>
      </span>
    </>
  );
}

export function UsageIndicatorAccountSummary({
  providerLabel,
  account,
  plan,
  status,
  limits,
  onRetry,
  statusAction,
  onManage,
  detail,
  disclosure,
  icon,
  pin,
}: UsageIndicatorAccountSummaryProps): JSX.Element {
  const [retrying, setRetrying] = useState(false);
  const handleRetry = (): void => {
    if (retrying || !onRetry) return;
    const request = onRetry();
    if (!(request instanceof Promise)) return;
    setRetrying(true);
    void request.finally(() => setRetrying(false));
  };
  const card = detail !== undefined;
  const folds = card ? disclosure : undefined;
  const ordered = folds
    ? orderAccountLimits(limits, folds.leadLimitId)
    : limits;
  const lead = ordered[0];
  const meterFolds =
    folds !== undefined &&
    lead !== undefined &&
    !lead.unlimited &&
    lead.usedPercent !== undefined;
  const shownLimits = folds
    ? folds.expanded
      ? ordered
      : ordered.slice(0, meterFolds ? 0 : 1)
    : limits;
  const mini =
    meterFolds && lead?.usedPercent !== undefined ? (
      <div
        data-testid="usage-indicator-account-mini"
        className={`w-20 shrink-0 ${folds.expanded ? 'invisible' : ''}`}
      >
        <UsageMeter
          percentage={lead.usedPercent}
          label={`${lead.label} used`}
        />
      </div>
    ) : undefined;
  const statusLine = status && (
    <p role="status" className="text-xs fg-secondary">
      {status}{' '}
      {statusAction && (
        <>
          <Button
            variant="link"
            onClick={statusAction.run}
            disabled={statusAction.busy}
            data-testid="usage-indicator-status-action"
          >
            {statusAction.label}
          </Button>{' '}
        </>
      )}
      {onRetry && (
        <Button
          variant="link"
          onClick={handleRetry}
          aria-busy={retrying || undefined}
          aria-disabled={retrying || undefined}
          data-testid="usage-indicator-retry"
        >
          <BusyLabel busy={retrying} busyText="Trying again…">
            Try again
          </BusyLabel>
        </Button>
      )}
    </p>
  );
  const limitRows = shownLimits.map((limit) => (
    <UsageIndicatorAccountLimitRow key={limit.id} limit={limit} />
  ));

  if (card) {
    const quiet = folds ? USAGE_DISCLOSURE_INK_CLASS : 'fg-secondary';
    const header = (
      <AccountCardHeader
        icon={icon}
        plan={plan ?? providerLabel}
        account={account}
        detail={detail}
        quiet={quiet}
        mini={mini}
        {...(folds ? { open: folds.expanded } : {})}
      />
    );
    const toggle = folds ? (
      <DisclosureToggle
        variant="usage-account"
        open={folds.expanded}
        onClick={folds.onToggle}
        data-testid="usage-indicator-account-toggle"
      >
        {header}
      </DisclosureToggle>
    ) : (
      <div className="flex flex-col gap-1.5 text-xs">{header}</div>
    );
    const pinNote =
      pin?.unavailableReason !== undefined ? (
        <p
          data-testid="usage-indicator-account-pin-note"
          className="text-2xs fg-tertiary"
        >
          {pin.unavailableReason}
        </p>
      ) : null;
    const pinProblem = pin?.problem ? (
      <Notice
        intent="attention"
        title={pin.problem.title}
        data-testid="usage-indicator-account-pin-problem"
      >
        <span className={REPLAY_BLOCK_CLASS}>{pin.problem.body}</span>
      </Notice>
    ) : null;
    return (
      <section
        data-testid="usage-indicator-account"
        aria-label={`${providerLabel} usage limits`}
        className="relative -mx-2 flex flex-col gap-2 rounded-md bg-depth px-2 pb-3 pt-2"
        {...(pin ? { 'data-pinned': pin.pinned ? 'true' : 'false' } : {})}
      >
        {pin ? (
          <div className="flex items-start gap-2">
            <div className="flex min-w-0 flex-1 flex-col">{toggle}</div>
            <AccountPinButton
              pin={pin}
              name={account ?? plan ?? providerLabel}
            />
          </div>
        ) : (
          toggle
        )}
        {pinNote}
        {statusLine}
        {limitRows}
        {pinProblem}
      </section>
    );
  }

  return (
    <section
      data-testid="usage-indicator-account"
      aria-label={`${providerLabel} usage limits`}
      className="flex flex-col gap-3"
    >
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="flex min-w-0 items-baseline gap-1">
          <span
            data-testid="usage-indicator-plan"
            className="shrink-0 fg-primary"
          >
            {plan ?? providerLabel}
          </span>
          {account && (
            <span
              data-testid="usage-indicator-account-label"
              className="min-w-0 truncate fg-secondary"
            >
              (
              <span className={REPLAY_BLOCK_CLASS} title={account}>
                {account}
              </span>
              )
            </span>
          )}
        </span>
        {onManage && (
          <UsageTextAction
            label="Manage"
            onClick={onManage}
            ariaLabel={`Manage ${providerLabel}`}
          />
        )}
      </div>
      {statusLine}
      {limitRows}
    </section>
  );
}

export interface UsageIndicatorUsage {
  reportedTurnUsage?: ReportedTurnUsage | null;
  contextTokens: number;
  contextWindow: number;
  totalCostUsd?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens?: number;
  durationMs?: number;
  numTurns: number;
  model: string;
}

const UNKNOWN_USAGE: UsageIndicatorUsage = {
  contextTokens: 0,
  contextWindow: 0,
  totalCostUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  durationMs: 0,
  numTurns: 0,
  model: '',
};

function isDomNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'nodeType' in value &&
    typeof value.nodeType === 'number'
  );
}

export function getUsageRingTone(percentage: number): ProgressTone {
  if (percentage >= 90) return 'destructive';
  if (percentage >= 70) return 'warning';
  return 'neutral';
}

export interface UsageIndicatorContextBreakdown {
  categories: Array<{
    name: string;
    tokens: number;
    kind: 'used' | 'free' | 'buffer' | 'deferred';
  }>;
  maxTokens: number;
}

export interface UsageIndicatorProps {
  accountUsage?: ReactNode;
  responseUsage?: UsageIndicatorResponse;
  usage: UsageIndicatorUsage | undefined;
  isCodex: boolean;
  modelLabel?: string;
  onSeeDetails?: () => void;
  contextBreakdown?: UsageIndicatorContextBreakdown;
  readonly costPreview?: ReactNode;
  readonly hideCost?: boolean;
  onOpenChange?: (open: boolean) => void;
  capsule?: boolean;
  seedUsage?: UsageIndicatorUsage;
  alignRef?: RefObject<HTMLElement | null>;
  creditBalance?: UsageIndicatorCreditBalance;
  weeklyLimit?: UsageIndicatorWeeklyLimit;
  contextWindowControl?: ReactNode;
  longContextThresholdTokens?: number;
}

export interface UsageIndicatorWeeklyLimit {
  readonly usedPercent: number;
}

const WEEKLY_EXIT = 'duration-120 ease-drawer motion-reduce:transition-none';

const WEEKLY_ENTER =
  'pointer-fine:group-hover/weekly:duration-180 group-focus-visible/weekly:duration-180 group-aria-expanded/weekly:duration-180 group-data-[open=true]/weekly:duration-180';

const WEEKLY_HOVER_FILL = `pointer-events-none absolute -right-2 -top-2 flex h-8 w-max items-center gap-2.5 bg-subtle pl-3.5 pr-2 opacity-0 usage-weekly-fill-closed transition-[clip-path,opacity] ${WEEKLY_EXIT} ${WEEKLY_ENTER} pointer-fine:group-hover/weekly:opacity-100 group-focus-visible/weekly:opacity-100 group-aria-expanded/weekly:opacity-100 group-data-[open=true]/weekly:opacity-100 pointer-fine:group-hover/weekly:usage-weekly-fill-open group-focus-visible/weekly:usage-weekly-fill-open group-aria-expanded/weekly:usage-weekly-fill-open group-data-[open=true]/weekly:usage-weekly-fill-open`;

const WEEKLY_PERCENT = `pointer-events-none flex h-4 items-center whitespace-nowrap text-2xs fg-primary opacity-0 translate-x-1 motion-reduce:translate-x-0 transition-[opacity,translate] motion-reduce:transition-opacity ${WEEKLY_EXIT} ${WEEKLY_ENTER} pointer-fine:group-hover/weekly:opacity-100 group-focus-visible/weekly:opacity-100 group-aria-expanded/weekly:opacity-100 group-data-[open=true]/weekly:opacity-100 pointer-fine:group-hover/weekly:translate-x-0 group-focus-visible/weekly:translate-x-0 group-aria-expanded/weekly:translate-x-0 group-data-[open=true]/weekly:translate-x-0`;

function WeeklyRing({
  value,
  tone,
  text,
}: {
  value: number;
  tone: ProgressTone;
  text: string;
}): JSX.Element {
  return (
    <span className="relative block h-4 w-4" aria-hidden>
      <span className={WEEKLY_HOVER_FILL} data-part="weekly-fill">
        <span className={WEEKLY_PERCENT} data-part="weekly-percent">
          {text}
        </span>
        <span className="h-4 w-4 shrink-0" />
      </span>
      <ProgressRing value={value} tone={tone} className="relative" />
    </span>
  );
}

export function UsageIndicator({
  usage: reportedUsage,
  isCodex,
  seedUsage,
  modelLabel,
  responseUsage: suppliedResponseUsage,
  accountUsage,
  onSeeDetails,
  contextBreakdown,
  costPreview,
  hideCost = false,
  onOpenChange,
  capsule = false,
  alignRef,
  creditBalance,
  weeklyLimit,
  contextWindowControl,
  longContextThresholdTokens,
}: UsageIndicatorProps): JSX.Element {
  const usage = reportedUsage ?? seedUsage ?? UNKNOWN_USAGE;
  const responseUsage =
    suppliedResponseUsage ??
    (usage.reportedTurnUsage !== undefined
      ? {
          title: 'Turn usage',
          message: usage.reportedTurnUsage
            ? 'Latest reported turn. Input excludes reported cached tokens.'
            : 'The provider has not reported token usage for this turn.',
          note: usage.reportedTurnUsage?.reasoningIncludedInOutput
            ? 'Output includes reasoning. Cost and context usage are unavailable.'
            : 'Cost and context usage are unavailable.',
          usage: usage.reportedTurnUsage ?? undefined,
        }
      : undefined);
  const [open, setOpen] = useState(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const handleClick = useCallback((): void => {
    setOpen((previous) => !previous);
  }, []);

  const closePopover = useCallback((): void => setOpen(false), []);

  useEffect(() => {
    if (!open) return undefined;
    const handler = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    const doc = getDocument(containerRef.current);
    doc.addEventListener('keydown', handler, true);
    return (): void => doc.removeEventListener('keydown', handler, true);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const handler = (e: MouseEvent): void => {
      const target = isDomNode(e.target) ? e.target : null;
      const insideTrigger =
        target !== null &&
        containerRef.current !== null &&
        containerRef.current.contains(target);
      const insidePopover =
        target !== null &&
        popoverRef.current !== null &&
        popoverRef.current.contains(target);
      if (!insideTrigger && !insidePopover) {
        setOpen(false);
      }
    };
    const doc = getDocument(containerRef.current);
    doc.addEventListener('mousedown', handler);
    return (): void => doc.removeEventListener('mousedown', handler);
  }, [open]);

  const showContextWindow =
    !responseUsage &&
    usage.contextWindow > 0 &&
    (usage.contextTokens > 0 || contextBreakdown !== undefined);
  const percentage = showContextWindow
    ? Math.min((usage.contextTokens / usage.contextWindow) * 100, 100)
    : 0;

  const weeklyPercent =
    weeklyLimit !== undefined && Number.isFinite(weeklyLimit.usedPercent)
      ? Math.min(Math.max(weeklyLimit.usedPercent, 0), 100)
      : undefined;
  const ringPercent = weeklyPercent ?? percentage;
  const ringTone = getUsageRingTone(ringPercent);

  const balance = isShowableCreditBalance(creditBalance)
    ? creditBalance
    : undefined;
  const balancePending = balance?.credits === null;
  const balanceText =
    balance && balance.credits !== null
      ? formatAiCreditsCount(balance.credits)
      : null;
  const accountSection = balance ? (
    <CreditBalanceRow balance={balance} />
  ) : (
    accountUsage
  );
  const wideTrigger = responseUsage !== undefined || balance !== undefined;
  const weeklyRing = capsule && !wideTrigger && weeklyPercent !== undefined;
  const triggerProps = {
    ref: triggerRef,
    onClick: handleClick,
    'aria-label': [
      'Usage indicator',
      weeklyPercent !== undefined
        ? `${formatUsagePercent(weeklyPercent)} of weekly limit used`
        : null,
      balanceText,
    ]
      .filter((part) => part !== null)
      .join(', '),
    'aria-haspopup': 'dialog',
    'aria-expanded': open,
    'data-testid': 'usage-indicator',
  } as const;

  return (
    <div ref={containerRef} className="relative">
      {wideTrigger ? (
        <ControlButton
          {...triggerProps}
          presentation="composer-toolbar-chip"
          appearance={{ variant: capsule ? 'capsule' : 'chip', shrinks: true }}
          aria-busy={balancePending ? true : undefined}
        >
          {responseUsage ? (
            balance ? null : (
              'Usage'
            )
          ) : (
            <ProgressRing value={ringPercent} tone={ringTone} />
          )}
          {balance && (
            <CreditBalanceFigure
              testId="usage-indicator-credit-balance"
              text={balanceText}
            />
          )}
        </ControlButton>
      ) : (
        <Button
          {...triggerProps}
          variant="ghost"
          size="md"
          iconOnly
          ink={weeklyRing ? 'static' : 'default'}
          touchArea="grown"
          className={weeklyRing ? 'group/weekly' : ''}
          data-weekly-trigger={weeklyRing ? true : undefined}
        >
          {weeklyRing ? (
            <WeeklyRing
              value={ringPercent}
              tone={ringTone}
              text={formatUsagePercent(weeklyPercent ?? 0)}
            />
          ) : (
            <ProgressRing value={ringPercent} tone={ringTone} />
          )}
        </Button>
      )}

      {open && (
        <Suspense fallback={null}>
          <UsagePopover
            usage={usage}
            modelLabel={modelLabel ?? usage.model}
            percentage={percentage}
            isCodex={isCodex}
            showContextWindow={showContextWindow}
            responseUsage={responseUsage}
            accountUsage={accountSection}
            contextBreakdown={contextBreakdown}
            costPreview={costPreview}
            hideCost={hideCost}
            contextWindowControl={contextWindowControl}
            longContextThresholdTokens={longContextThresholdTokens}
            onSeeDetails={
              onSeeDetails
                ? (): void => {
                    setOpen(false);
                    onSeeDetails();
                  }
                : undefined
            }
            onClose={closePopover}
            anchorRef={containerRef}
            {...(alignRef ? { alignRef } : {})}
            returnFocusRef={triggerRef}
            popoverRef={popoverRef}
          />
        </Suspense>
      )}
    </div>
  );
}
