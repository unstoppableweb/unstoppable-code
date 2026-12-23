'use client';

import {
  Fragment,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  Badge,
  Button,
  Divider,
  formatUsagePercent,
  formatUsageResetPhrase,
  formatUsageUpdatedPhrase,
  ModelProviderIcon,
  ProgressBar,
  type ProgressTone,
  StatusLabel,
  UsageRefreshButton,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  SIDEBAR_USAGE_ALERT_TEXT,
  sidebarAccountUsageAge,
  sidebarAccountUsageAlert,
  sidebarAccountUsageAlertLabel,
  sidebarAccountUsageChips,
  sidebarAccountUsageFit,
  sidebarAccountUsageOrder,
  sidebarAccountUsagePercent,
  sidebarAccountUsageSummary,
  sidebarAccountUsageTone,
  sidebarUsagePoolAccountState,
  sidebarUsagePoolStatus,
  type SidebarAccountUsage,
  type SidebarUsageAccount,
  type SidebarUsagePool,
  type SidebarUsageTone,
} from './sidebar-account-usage';

const PERCENT_TONE_CLASS: Record<SidebarUsageTone, string> = {
  muted: 'fg-secondary',
  warning: 'fg-warning',
  danger: 'fg-destructive',
};

const BAR_TONE: Record<SidebarUsageTone, ProgressTone> = {
  muted: 'accent',
  warning: 'warning',
  danger: 'destructive',
};

/**
 * What stands in for the % when an account's usage can't be shown because of
 * a problem, in the %'s place and type, in red (Sergii, 2026-12-21).
 */
const ALERT_MARK = '--';

/** One account's logo and share, or the red `--` when it can't be read. */
function SidebarUsageItem({
  account,
  measure = false,
}: {
  readonly account: SidebarUsageAccount;
  /** The copy the row measures: no name, test id or state. */
  readonly measure?: boolean;
}): JSX.Element {
  const percent = sidebarAccountUsagePercent(account);
  const alert = sidebarAccountUsageAlert(account);
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 fg-secondary"
      {...(measure
        ? {}
        : {
            ...(alert
              ? { title: sidebarAccountUsageAlertLabel(account, alert) }
              : {}),
            'data-testid': `sidebar-account-usage-chip-${account.provider}`,
            'data-usage-state':
              alert === 'login'
                ? 'needs-reconnect'
                : (alert ??
                  (percent === null
                    ? 'no-data'
                    : sidebarAccountUsageTone(percent))),
          })}
    >
      <ModelProviderIcon provider={account.provider} size="xs" />
      {alert ? (
        <StatusLabel
          {...(measure
            ? {}
            : {
                'data-testid': `sidebar-account-usage-alert-${account.provider}`,
              })}
        >
          {ALERT_MARK}
        </StatusLabel>
      ) : percent === null ? null : (
        <span className={PERCENT_TONE_CLASS[sidebarAccountUsageTone(percent)]}>
          {formatUsagePercent(percent)}
        </span>
      )}
    </span>
  );
}

/**
 * The account row's second line (CAN-10774): one logo and the highest
 * limit's share per connected account, accounts that need a look first.
 * Only whole chips show: what doesn't fit the line's width (or past four
 * accounts) folds into `+N`, which names them on hover. Decorative for
 * assistive tech: the account button's name carries the same summary.
 */
export function SidebarAccountUsageRow({
  accounts,
}: {
  readonly accounts: readonly SidebarUsageAccount[];
}): JSX.Element {
  const ordered = useMemo(() => sidebarAccountUsageOrder(accounts), [accounts]);
  const { shown, overflow } = useMemo(
    () => sidebarAccountUsageChips(ordered),
    [ordered],
  );
  const lineRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  // How many of `shown` fit whole; null until the line is measured.
  const [fit, setFit] = useState<number | null>(null);
  useLayoutEffect(() => {
    const line = lineRef.current;
    const measure = measureRef.current;
    if (!line || !measure) return undefined;
    const update = (): void => {
      // The measured copy holds every shown chip, then the `+N` chip.
      const widths = Array.from(
        measure.children,
        (child) => child.getBoundingClientRect().width,
      );
      const moreWidth = widths.pop() ?? 0;
      setFit(
        sidebarAccountUsageFit({
          chipWidths: widths,
          moreWidth,
          gap: Number.parseFloat(getComputedStyle(line).columnGap) || 0,
          available: line.getBoundingClientRect().width,
          more: overflow > 0,
        }),
      );
    };
    update();
    if (typeof ResizeObserver === 'undefined') return undefined;
    // The line's width follows the sidebar; the chips' widths follow the font.
    const observer = new ResizeObserver(update);
    observer.observe(line);
    observer.observe(measure);
    return (): void => observer.disconnect();
  }, [shown, overflow]);
  const visible = fit === null ? shown : shown.slice(0, fit);
  const hidden = ordered.slice(visible.length);
  return (
    <span
      ref={lineRef}
      aria-hidden="true"
      className="relative flex min-w-0 items-center gap-2.5 overflow-hidden text-2xs leading-tight tabular-nums"
      data-testid="sidebar-account-usage-row"
    >
      {visible.map((account) => (
        <SidebarUsageItem key={account.key} account={account} />
      ))}
      {hidden.length > 0 ? (
        <span
          className="shrink-0 fg-secondary"
          title={sidebarAccountUsageSummary(hidden)}
          data-testid="sidebar-account-usage-overflow"
        >
          +{hidden.length}
        </span>
      ) : null}
      <span
        ref={measureRef}
        className="pointer-events-none invisible absolute left-0 top-0 flex w-max items-center gap-2.5"
      >
        {shown.map((account) => (
          <SidebarUsageItem key={account.key} account={account} measure />
        ))}
        {/* The widest count it can show: every account. */}
        <span className="shrink-0 fg-secondary">+{ordered.length}</span>
      </span>
    </span>
  );
}

/**
 * A proxied provider's pool in the card (CAN-10871): how much of the pool is
 * used, how many accounts can take work, then one compact row per account.
 */
function SidebarUsagePoolLines({
  provider,
  pool,
  nowMs,
}: {
  readonly provider: string;
  readonly pool: SidebarUsagePool;
  readonly nowMs: number;
}): JSX.Element {
  const status = sidebarUsagePoolStatus(pool, nowMs);
  return (
    <>
      <div className="flex flex-col gap-1">
        {pool.usedPercent === null ? (
          <span className="text-xs fg-tertiary">Usage not reported</span>
        ) : (
          <ProgressBar
            value={pool.usedPercent}
            label="Pool used"
            valueText={formatUsagePercent(pool.usedPercent)}
            tone={BAR_TONE[sidebarAccountUsageTone(pool.usedPercent)]}
            size="compact"
            dataTestId={`sidebar-account-usage-pool-${provider}`}
          />
        )}
        {pool.ready === 0 ? (
          <StatusLabel
            size="2xs"
            data-testid={`sidebar-account-usage-pool-status-${provider}`}
          >
            {status}
          </StatusLabel>
        ) : (
          <span
            className="text-2xs fg-tertiary"
            data-testid={`sidebar-account-usage-pool-status-${provider}`}
          >
            {status}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        {pool.accounts.map((poolAccount) => {
          const state = sidebarUsagePoolAccountState(poolAccount, nowMs);
          const percent =
            poolAccount.blocked === null ? poolAccount.usedPercent : 100;
          const value =
            state ?? (percent === null ? null : formatUsagePercent(percent));
          return (
            <div
              key={poolAccount.key}
              // The value sizes to its text ("Back Tue 1:40 PM") and the name
              // truncates instead.
              className="grid grid-cols-[minmax(0,1fr)_3.5rem_auto] items-center gap-2 text-2xs"
              data-testid={`sidebar-account-usage-pool-account-${provider}`}
            >
              <span className="flex min-w-0 items-baseline gap-1">
                <span
                  className={`${REPLAY_BLOCK_CLASS} min-w-0 truncate ${poolAccount.blocked === null ? 'fg-secondary' : 'fg-tertiary'}`}
                  title={poolAccount.label ?? undefined}
                >
                  {poolAccount.label ?? 'Unnamed account'}
                </span>
                {poolAccount.plan ? (
                  <span className="shrink-0 fg-tertiary">
                    {poolAccount.plan}
                  </span>
                ) : null}
              </span>
              {percent === null ? (
                <span />
              ) : (
                <ProgressBar
                  value={percent}
                  // Never the account's email: the bar is outside the
                  // replay-blocked name, which already names the row.
                  label="Account used"
                  valueText={formatUsagePercent(percent)}
                  hideLabel
                  tone={
                    poolAccount.blocked === null
                      ? BAR_TONE[sidebarAccountUsageTone(percent)]
                      : 'neutral'
                  }
                  size="compact"
                />
              )}
              <span
                className={`whitespace-nowrap text-right tabular-nums ${
                  state === null && percent !== null
                    ? PERCENT_TONE_CLASS[sidebarAccountUsageTone(percent)]
                    : 'fg-tertiary'
                }`}
                title={value ?? undefined}
                data-testid={`sidebar-account-usage-pool-account-value-${provider}`}
              >
                {value}
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}

function SidebarUsageAccountBlock({
  account,
  nowMs,
  onReconnect,
  onRefresh,
  refreshing,
}: {
  readonly account: SidebarUsageAccount;
  readonly nowMs: number;
  readonly onReconnect?: (accountKey: string) => void;
  readonly onRefresh?: () => void;
  readonly refreshing: boolean;
}): JSX.Element {
  const alert = sidebarAccountUsageAlert(account);
  return (
    <div
      className="flex flex-col gap-2"
      data-testid={`sidebar-account-usage-account-${account.provider}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <ModelProviderIcon provider={account.provider} size="md" />
        <span className="shrink-0 text-xs font-semibold fg-primary">
          {account.name}
        </span>
        {account.plan ? <Badge>{account.plan}</Badge> : null}
        {account.accountLabel ? (
          <span
            className={`${REPLAY_BLOCK_CLASS} ml-auto min-w-0 truncate text-2xs fg-tertiary`}
            title={account.accountLabel}
          >
            {account.accountLabel}
          </span>
        ) : account.pool?.routing ? (
          <span className="ml-auto min-w-0 truncate text-2xs fg-tertiary">
            {account.pool.routing}
          </span>
        ) : null}
      </div>
      {account.pool ? (
        <SidebarUsagePoolLines
          provider={account.provider}
          pool={account.pool}
          nowMs={nowMs}
        />
      ) : alert ? (
        <div
          className="flex items-center justify-between gap-2 text-xs"
          data-testid={`sidebar-account-usage-alert-line-${account.provider}`}
        >
          <StatusLabel>{SIDEBAR_USAGE_ALERT_TEXT[alert]}</StatusLabel>
          {alert === 'login' ? (
            onReconnect ? (
              <Button
                variant="link"
                onClick={() => onReconnect(account.key)}
                aria-label={`Log in to ${account.name}`}
                data-testid={`sidebar-account-usage-reconnect-${account.provider}`}
              >
                Log in
              </Button>
            ) : null
          ) : onRefresh ? (
            <Button
              variant="link"
              onClick={refreshing ? undefined : onRefresh}
              // Keeps a pressed button focusable while the refresh runs.
              aria-disabled={refreshing || undefined}
              aria-label={
                refreshing ? 'Trying again…' : `Try again for ${account.name}`
              }
              data-testid={`sidebar-account-usage-retry-${account.provider}`}
            >
              {refreshing ? 'Trying again…' : 'Try again'}
            </Button>
          ) : null}
        </div>
      ) : account.limits.length === 0 ? (
        <span className="text-xs fg-tertiary">
          {account.note ?? 'Usage not reported'}
        </span>
      ) : (
        account.limits.map((limit) => {
          const reset = formatUsageResetPhrase(limit.resetsAt, nowMs);
          const tone = sidebarAccountUsageTone(limit.usedPercent);
          return (
            <div key={limit.key} className="flex flex-col gap-1">
              <ProgressBar
                value={limit.usedPercent}
                label={limit.title}
                valueText={formatUsagePercent(limit.usedPercent)}
                tone={BAR_TONE[tone]}
                size="compact"
                dataTestId={`sidebar-account-usage-limit-${account.provider}-${limit.key}`}
              />
              {reset ? (
                <span className="text-2xs fg-tertiary">Resets {reset}</span>
              ) : null}
            </div>
          );
        })
      )}
    </div>
  );
}

/**
 * The hover card above the account row: every connected account with each
 * limit as a bar and its reset, then when the numbers were read and the way
 * to the accounts settings.
 */
export function SidebarAccountUsageCard({
  usage,
  nowMs,
}: {
  readonly usage: SidebarAccountUsage;
  readonly nowMs: number;
}): JSX.Element {
  const updated = formatUsageUpdatedPhrase(usage.updatedAt, nowMs);
  const age = sidebarAccountUsageAge(usage.updatedAt, nowMs);
  return (
    <div
      className="flex flex-col gap-3"
      data-testid="sidebar-account-usage-card"
    >
      <span className="text-xs font-medium fg-secondary">
        Connected accounts
      </span>
      <div className="flex flex-col gap-2.5">
        {usage.accounts.map((account, index) => (
          <Fragment key={account.key}>
            {index > 0 ? <Divider tone="subtle" /> : null}
            <SidebarUsageAccountBlock
              account={account}
              nowMs={nowMs}
              {...(usage.onReconnect ? { onReconnect: usage.onReconnect } : {})}
              {...(usage.onRefresh ? { onRefresh: usage.onRefresh } : {})}
              refreshing={usage.refreshing ?? false}
            />
          </Fragment>
        ))}
      </div>
      <Divider tone="subtle" />
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="flex min-w-0 items-center gap-1">
          {usage.onRefresh ? (
            <UsageRefreshButton
              refreshing={usage.refreshing ?? false}
              onRefresh={usage.onRefresh}
              {...(updated ? { tooltip: updated } : {})}
              testId="sidebar-account-usage-refresh"
            />
          ) : null}
          {age ? (
            <span
              className="fg-tertiary tabular-nums"
              data-testid="sidebar-account-usage-updated"
            >
              {age}
            </span>
          ) : null}
        </span>
        <Button
          variant="link"
          onClick={usage.onManage}
          data-testid="sidebar-account-usage-manage"
        >
          Manage
        </Button>
      </div>
    </div>
  );
}
