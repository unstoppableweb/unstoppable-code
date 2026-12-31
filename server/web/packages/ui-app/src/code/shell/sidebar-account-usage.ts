import {
  formatUsagePercent,
  usageRemainingPercent,
} from '@canopy/ui-shared/components';

export interface SidebarUsageLimit {
  readonly key: string;
  readonly title: string;
  readonly usedPercent: number;
  readonly resetsAt?: string | number;
}

export type SidebarUsageAccountStatus = 'connected' | 'needs-reconnect';

export type SidebarUsageIssue = 'paused' | 'unavailable';

export type SidebarUsagePoolBlock =
  | 'cooling'
  | 'login'
  | 'off'
  | 'error'
  | 'pending'
  | 'refreshing';

export interface SidebarUsagePoolAccount {
  readonly key: string;
  readonly label: string | null;
  readonly plan: string | null;
  readonly usedPercent: number | null;
  readonly limit: {
    readonly title: string;
    readonly resetsAt: string | null;
  } | null;
  readonly blocked: SidebarUsagePoolBlock | null;
  readonly availableAt: string | null;
}

export interface SidebarUsagePool {
  readonly usedPercent: number | null;
  readonly ready: number;
  readonly accounts: readonly SidebarUsagePoolAccount[];
  readonly routing: string | null;
}

export interface SidebarUsageAccount {
  readonly key: string;
  readonly provider: string;
  readonly name: string;
  readonly plan?: string | null;
  readonly accountLabel?: string | null;
  readonly status: SidebarUsageAccountStatus;
  readonly remainingCredits?: number;
  readonly updatedAt?: string;
  readonly limits: readonly SidebarUsageLimit[];
  readonly note?: string | null;
  readonly issue?: SidebarUsageIssue | null;
  readonly pool?: SidebarUsagePool | null;
}

export interface SidebarAccountUsage {
  readonly accounts: readonly SidebarUsageAccount[];
  readonly onReconnect?: (accountKey: string) => void;
  readonly onManage: () => void;
  readonly onOpen?: (providers: readonly string[]) => void;
  readonly onPoolUsageMissing?: () => void;
}

export function sidebarUsagePoolAccountsWithoutUsage(
  accounts: readonly SidebarUsageAccount[],
): string {
  return accounts
    .flatMap((account) =>
      (account.pool?.accounts ?? [])
        .filter(
          (poolAccount) =>
            poolAccount.blocked === null && poolAccount.usedPercent === null,
        )
        .map((poolAccount) => `${account.key}/${poolAccount.key}`),
    )
    .join(' ');
}

export const SIDEBAR_USAGE_WARNING_PERCENT = 70;
export const SIDEBAR_USAGE_DANGER_PERCENT = 90;

export function sidebarAccountUsagePercent(
  account: SidebarUsageAccount,
): number | null {
  if (account.status !== 'connected') return null;
  if (account.pool) return account.pool.usedPercent;
  let highest: number | null = null;
  for (const limit of account.limits) {
    if (!Number.isFinite(limit.usedPercent)) continue;
    if (highest === null || limit.usedPercent > highest) {
      highest = limit.usedPercent;
    }
  }
  return highest;
}

export type SidebarUsageTone = 'muted' | 'warning' | 'danger';

export function sidebarAccountUsageTone(percent: number): SidebarUsageTone {
  if (percent >= SIDEBAR_USAGE_DANGER_PERCENT) return 'danger';
  if (percent >= SIDEBAR_USAGE_WARNING_PERCENT) return 'warning';
  return 'muted';
}

function formatSidebarUsageRemaining(usedPercent: number): string {
  return `${formatUsagePercent(usageRemainingPercent(usedPercent))} remaining`;
}

export type SidebarUsageAlert = 'login' | 'unusable' | SidebarUsageIssue;

export function sidebarAccountUsageAlert(
  account: SidebarUsageAccount,
): SidebarUsageAlert | null {
  if (account.status === 'needs-reconnect') return 'login';
  if (sidebarAccountUsagePercent(account) !== null) return null;
  if (
    account.pool?.ready === 0 &&
    account.pool.accounts.some(
      ({ blocked }) => blocked !== 'pending' && blocked !== 'refreshing',
    )
  ) {
    return 'unusable';
  }
  return account.issue ?? null;
}

export interface SidebarUsageGroup {
  readonly key: string;
  readonly accounts: readonly SidebarUsageAccount[];
  readonly single: SidebarUsageAccount | null;
}

export function sidebarUsageGroups(
  accounts: readonly SidebarUsageAccount[],
): readonly SidebarUsageGroup[] {
  const buckets: Record<'claude' | 'codex' | 'others', SidebarUsageAccount[]> =
    {
      claude: [],
      codex: [],
      others: [],
    };
  for (const account of accounts) {
    const { provider } = account;
    const key =
      provider === 'claude' || provider === 'codex' ? provider : 'others';
    buckets[key].push(account);
  }
  const groups: SidebarUsageGroup[] = [];
  for (const [key, members] of Object.entries(buckets)) {
    if (!members.length) continue;
    const single = members.length === 1 ? members[0] : null;
    groups.push({ key: single?.key ?? key, accounts: members, single });
  }
  return groups;
}

export function sidebarUsageGroupPercent(
  group: SidebarUsageGroup,
): number | null {
  const readings = group.accounts
    .map(sidebarAccountUsagePercent)
    .filter((value) => value !== null);
  return readings.length ? Math.max(...readings) : null;
}

export const SIDEBAR_USAGE_ALERT_TEXT: Record<SidebarUsageAlert, string> = {
  login: 'Log in to see usage',
  unusable: 'No account can take work',
  paused: 'Usage checks paused',
  unavailable: 'Usage unavailable',
};

export function sidebarUsageLimitTitle(title: string): string {
  if (title === '7-day window' || title === '7-day primary') {
    return 'Weekly limit';
  }
  if (title === '5-hour window' || title === '5-hour primary') {
    return '5-hour limit';
  }
  return title;
}

export const SIDEBAR_USAGE_POOL_AVERAGE_LABEL = 'Average left';

export function sidebarUsageTooltip(
  account: SidebarUsageAccount,
  grouped: boolean,
): string {
  const alert = sidebarAccountUsageAlert(account);
  const used = sidebarAccountUsagePercent(account);
  if (used === null) {
    const status = alert
      ? SIDEBAR_USAGE_ALERT_TEXT[alert]
      : account.pool?.ready === 0
        ? SIDEBAR_USAGE_ALERT_TEXT.unusable
        : (account.note ?? 'Usage not reported');
    return grouped ? `${account.name} · ${status}` : status;
  }
  if (grouped) return `${account.name} · ${formatSidebarUsageRemaining(used)}`;
  const limit = account.limits.find((entry) => entry.usedPercent === used);
  return limit
    ? `${sidebarUsageLimitTitle(limit.title)} · ${formatSidebarUsageRemaining(used)}`
    : `${SIDEBAR_USAGE_POOL_AVERAGE_LABEL} · ${formatUsagePercent(usageRemainingPercent(used))}`;
}

const WEEKDAY_CLOCK_MAX_MS = 6 * 24 * 60 * 60 * 1000;

export function sidebarUsageClock(
  at: string | number,
  nowMs: number,
): string | null {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  if (date.toDateString() === new Date(nowMs).toDateString()) {
    return date.toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    });
  }
  return date.getTime() - nowMs < WEEKDAY_CLOCK_MAX_MS
    ? date.toLocaleString(undefined, {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function sidebarUsagePoolBackMs(
  account: SidebarUsagePoolAccount,
  nowMs: number,
): number | null {
  if (account.blocked !== 'cooling') return null;
  const backMs = Date.parse(account.availableAt ?? '');
  return backMs > nowMs ? backMs : null;
}

function sidebarUsagePoolBlockedText(
  blocked: SidebarUsagePoolBlock,
  count: number,
): string {
  switch (blocked) {
    case 'cooling':
      return count === 1 ? '1 at its limit' : `${count} at their limits`;
    case 'login':
      return count === 1 ? '1 needs login' : `${count} need login`;
    case 'off':
      return `${count} turned off`;
    case 'error':
      return `${count} can't be used`;
    case 'pending':
      return `${count} finishing login`;
    case 'refreshing':
      return `${count} refreshing`;
  }
}

export function sidebarUsagePoolStatus(
  pool: SidebarUsagePool,
  nowMs: number,
): string {
  let nextMs: number | null = null;
  const blockedCounts = new Map<SidebarUsagePoolBlock, number>();
  for (const account of pool.accounts) {
    if (account.blocked !== null) {
      blockedCounts.set(
        account.blocked,
        (blockedCounts.get(account.blocked) ?? 0) + 1,
      );
    }
    const backMs = sidebarUsagePoolBackMs(account, nowMs);
    if (backMs !== null && (nextMs === null || backMs < nextMs)) {
      nextMs = backMs;
    }
  }
  const next = nextMs === null ? null : sidebarUsageClock(nextMs, nowMs);
  const parts =
    pool.ready === 0
      ? [SIDEBAR_USAGE_ALERT_TEXT.unusable]
      : [
          `${pool.ready} ${pool.ready === 1 ? 'account' : 'accounts'} ready`,
          ...Array.from(blockedCounts, ([blocked, count]) =>
            sidebarUsagePoolBlockedText(blocked, count),
          ),
        ];
  if (next !== null) parts.push(`next free ${next}`);
  return parts.join(' · ');
}

export function sidebarUsagePoolAccountLimit(
  account: SidebarUsagePoolAccount,
  nowMs: number,
): string | null {
  const reachedLimit =
    account.blocked === 'cooling' && account.usedPercent === 100;
  if (account.limit === null || (account.blocked !== null && !reachedLimit)) {
    return null;
  }
  const title = sidebarUsageLimitTitle(account.limit.title);
  const resetMs = Date.parse(account.limit.resetsAt ?? '');
  const reset = resetMs > nowMs ? sidebarUsageClock(resetMs, nowMs) : null;
  return reset === null ? title : `${title} · resets ${reset}`;
}

export function sidebarUsagePoolAccountState(
  account: SidebarUsagePoolAccount,
  nowMs: number,
): string | null {
  switch (account.blocked) {
    case null:
      return account.usedPercent === null ? 'No usage yet' : null;
    case 'cooling': {
      const backMs = sidebarUsagePoolBackMs(account, nowMs);
      const back = backMs === null ? null : sidebarUsageClock(backMs, nowMs);
      return back === null ? 'Limit reached' : `Back ${back}`;
    }
    case 'login':
      return 'Log in';
    case 'off':
      return 'Turned off';
    case 'error':
      return "Can't be used";
    case 'pending':
      return 'Finishing login';
    case 'refreshing':
      return 'Refreshing';
  }
}
