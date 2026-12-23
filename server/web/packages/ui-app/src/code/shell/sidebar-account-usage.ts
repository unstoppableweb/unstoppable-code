import { formatUsagePercent } from '@canopy/ui-shared/components';
import { formatCompactAge } from '@canopy/ui-shared/lib/format-relative-time';

/**
 * The connected agent accounts the sidebar's account row lists under the
 * person's name (CAN-10774), as display data. Hosts map their own usage
 * reads into this shape; the row and its hover card only draw it.
 */

/** One plan limit with a known used share. */
export interface SidebarUsageLimit {
  /** Stable across refreshes. */
  readonly key: string;
  /** The limit's name as the Usage page shows it (`Current session`, `5-hour window`). */
  readonly title: string;
  /** 0–100 as the provider reported it; may exceed 100. */
  readonly usedPercent: number;
  readonly resetsAt?: string | number;
}

/**
 * `connected`: signed in, usage known or not. `needs-reconnect`: the
 * provider rejected the stored sign-in, so its usage can't be read.
 */
export type SidebarUsageAccountStatus = 'connected' | 'needs-reconnect';

/**
 * Why a connected account shows no numbers, when the host knows of a passing
 * problem: `paused` (the provider is limiting usage checks) or `unavailable`
 * (the read failed). A signed-out account is `needs-reconnect` instead, which
 * wins over either.
 */
export type SidebarUsageIssue = 'paused' | 'unavailable';

/**
 * Why an account proxy pool account can't take work now: at a limit
 * (`cooling`), needs a new sign-in (`login`), turned off (`off`), failing
 * (`error`), finishing its sign-in (`pending`), or refreshing with no usage
 * known (`refreshing`).
 */
export type SidebarUsagePoolBlock =
  | 'cooling'
  | 'login'
  | 'off'
  | 'error'
  | 'pending'
  | 'refreshing';

/** One account in an account proxy pool (CAN-10871). */
export interface SidebarUsagePoolAccount {
  /** Stable per account within its pool. */
  readonly key: string;
  /** Email or account name, when the host knows one. Private: replay-blocked. */
  readonly label: string | null;
  /** Plan badge without the provider (`Max 20x`, `API key`), when known. */
  readonly plan: string | null;
  /** Its highest limit's share, 0–100; null while none is known. */
  readonly usedPercent: number | null;
  /** Why it can't take work; null when it can. */
  readonly blocked: SidebarUsagePoolBlock | null;
  /** When a cooling account can serve again (ISO time), when known. */
  readonly availableAt: string | null;
}

/**
 * An account proxy pool shown as one account (CAN-10871): its accounts and
 * how much of the pool is used.
 */
export interface SidebarUsagePool {
  /**
   * The average of each account's highest share, an account that can't take
   * work counting 100, rounded; null while no account has a value.
   */
  readonly usedPercent: number | null;
  /** How many accounts can take work. */
  readonly ready: number;
  readonly accounts: readonly SidebarUsagePoolAccount[];
  /** How the proxy picks an account (`Round robin`), when the host knows. */
  readonly routing: string | null;
}

export interface SidebarUsageAccount {
  /** Stable per account; also what `onReconnect` receives. */
  readonly key: string;
  /** Glyph for `ModelProviderIcon` (`claude`, `codex`, `cursor`…). */
  readonly provider: string;
  /** The provider's name (`Claude`). */
  readonly name: string;
  /** Plan badge without the provider (`Max 20x`), when known. */
  readonly plan?: string | null;
  /** The signed-in account (an email or label). Private: replay-blocked. */
  readonly accountLabel?: string | null;
  readonly status: SidebarUsageAccountStatus;
  /** Limits with a known share. Empty means logo only. */
  readonly limits: readonly SidebarUsageLimit[];
  /**
   * Shown instead of bars when the account has none, for a reason the host
   * knows (`Runs through the account proxy`). Defaults to `Usage not reported`.
   */
  readonly note?: string | null;
  /** A passing problem reading usage; marked only while no numbers show. */
  readonly issue?: SidebarUsageIssue | null;
  /** The account proxy pool this provider runs through, in place of `limits`. */
  readonly pool?: SidebarUsagePool | null;
}

export interface SidebarAccountUsage {
  readonly accounts: readonly SidebarUsageAccount[];
  /** When the numbers shown were read; drives `Updated …`. */
  readonly updatedAt?: string | number | null;
  /** Opens the existing sign-in for a `needs-reconnect` account. */
  readonly onReconnect?: (accountKey: string) => void;
  /** Opens the existing accounts settings. */
  readonly onManage: () => void;
  /** Reads usage again, as the Usage page's refresh does. */
  readonly onRefresh?: () => void;
  /** A refresh is running. */
  readonly refreshing?: boolean;
  /**
   * The card opened. A host whose numbers refresh only on request can read
   * them again here, under its own floor.
   */
  readonly onOpen?: () => void;
  /**
   * A pool account that can take work has no share yet (just signed in, or
   * never read). Called when the row shows such accounts and again each time
   * that set changes, never on a plain re-render (CAN-10871).
   */
  readonly onPoolUsageMissing?: () => void;
}

/**
 * The pool accounts that can take work but have no share yet, as one key;
 * empty when there are none. The row asks for usage when it changes.
 */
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

/**
 * The card footer's short age of the numbers shown: `now` within a minute
 * (or a read newer than the card's clock), then `2m`, `1h`, `3d`. Null when
 * the time is missing or unreadable.
 */
export function sidebarAccountUsageAge(
  updatedAt: string | number | null | undefined,
  nowMs: number,
): string | null {
  if (updatedAt === null || updatedAt === undefined || updatedAt === '') {
    return null;
  }
  const updatedMs = new Date(updatedAt).getTime();
  if (!Number.isFinite(updatedMs)) return null;
  return nowMs - updatedMs < 60_000
    ? 'now'
    : formatCompactAge(updatedMs, nowMs);
}

/** Amber from here (Sergii's approved mock; the same break as the composer's usage meter). */
export const SIDEBAR_USAGE_WARNING_PERCENT = 70;
/** Red from here. */
export const SIDEBAR_USAGE_DANGER_PERCENT = 90;

/** More accounts than this collapse the row to the first three and `+N`. */
const SIDEBAR_USAGE_MAX_CHIPS = 4;
const SIDEBAR_USAGE_COLLAPSED_CHIPS = 3;

/**
 * How close the account is to being blocked: the highest share among its
 * limits, or a pool's used share. Null when it has none, or can't be read
 * (needs reconnecting).
 */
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

export interface SidebarUsageChips {
  readonly shown: readonly SidebarUsageAccount[];
  /** Accounts left out of the row, shown as `+N`; 0 for none. */
  readonly overflow: number;
}

/**
 * How many of the row's chips fit whole in `available` pixels: all of them
 * when they fit and nothing else must show, otherwise as many as fit beside
 * the `+N` chip. Chips sit `gap` apart; may be 0.
 */
export function sidebarAccountUsageFit({
  chipWidths,
  moreWidth,
  gap,
  available,
  more,
}: {
  readonly chipWidths: readonly number[];
  readonly moreWidth: number;
  readonly gap: number;
  readonly available: number;
  /** `+N` shows whatever fits (the row already leaves accounts out). */
  readonly more: boolean;
}): number {
  // Sub-pixel layout: a chip that overshoots by less than this still shows whole.
  const limit = available + 0.5;
  const all = chipWidths.reduce(
    (total, width, index) => total + width + (index > 0 ? gap : 0),
    0,
  );
  if (!more && all <= limit) return chipWidths.length;
  let used = moreWidth;
  let count = 0;
  for (const width of chipWidths) {
    if (used + gap + width > limit) break;
    used += gap + width;
    count += 1;
  }
  return count;
}

/** Every account up to four; beyond that the first three and a count. */
export function sidebarAccountUsageChips(
  accounts: readonly SidebarUsageAccount[],
): SidebarUsageChips {
  if (accounts.length <= SIDEBAR_USAGE_MAX_CHIPS) {
    return { shown: accounts, overflow: 0 };
  }
  return {
    shown: accounts.slice(0, SIDEBAR_USAGE_COLLAPSED_CHIPS),
    overflow: accounts.length - SIDEBAR_USAGE_COLLAPSED_CHIPS,
  };
}

/**
 * A problem worth marking in the account's % slot: `login` when it is signed
 * out, else its `issue` while it shows no numbers. Null for an account that
 * simply reports none.
 */
export type SidebarUsageAlert = 'login' | SidebarUsageIssue;

export function sidebarAccountUsageAlert(
  account: SidebarUsageAccount,
): SidebarUsageAlert | null {
  if (account.status === 'needs-reconnect') return 'login';
  if (!account.issue || sidebarAccountUsagePercent(account) !== null) {
    return null;
  }
  return account.issue;
}

/**
 * Whether the account needs a look: its usage can't be read (the red `--`)
 * or it is at the red share. These lead the row so `+N` never hides one.
 */
function sidebarAccountUsageUrgent(account: SidebarUsageAccount): boolean {
  if (sidebarAccountUsageAlert(account) !== null) return true;
  const percent = sidebarAccountUsagePercent(account);
  return percent !== null && percent >= SIDEBAR_USAGE_DANGER_PERCENT;
}

/** The row's order: urgent accounts first, each group in the host's order. */
export function sidebarAccountUsageOrder(
  accounts: readonly SidebarUsageAccount[],
): readonly SidebarUsageAccount[] {
  return [
    ...accounts.filter(sidebarAccountUsageUrgent),
    ...accounts.filter((account) => !sidebarAccountUsageUrgent(account)),
  ];
}

/** The alert's line in the hover card. */
export const SIDEBAR_USAGE_ALERT_TEXT: Record<SidebarUsageAlert, string> = {
  login: 'Log in to see usage',
  paused: 'Usage checks paused',
  unavailable: 'Usage unavailable',
};

/** The marked logo's name: `Claude: usage checks paused`. */
export function sidebarAccountUsageAlertLabel(
  account: SidebarUsageAccount,
  alert: SidebarUsageAlert,
): string {
  return `${account.name}: ${SIDEBAR_USAGE_ALERT_TEXT[alert].toLowerCase()}`;
}

/**
 * What row 2 says, in its order, for the account button's accessible name:
 * `Codex: log in to see usage, Claude 42%, Cursor`.
 */
export function sidebarAccountUsageSummary(
  accounts: readonly SidebarUsageAccount[],
): string {
  return sidebarAccountUsageOrder(accounts)
    .map((account) => {
      const alert = sidebarAccountUsageAlert(account);
      if (alert) return sidebarAccountUsageAlertLabel(account, alert);
      const percent = sidebarAccountUsagePercent(account);
      return percent === null
        ? account.name
        : `${account.name} ${formatUsagePercent(percent)}`;
    })
    .join(', ');
}

/**
 * A time in the card as a clock: `13:40` today, `Tue 13:40` on another day,
 * in the viewer's locale and time zone. Null when unreadable.
 */
export function sidebarUsageClock(
  at: string | number,
  nowMs: number,
): string | null {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toDateString() === new Date(nowMs).toDateString()
    ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleString(undefined, {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      });
}

/** When an account that can't take work is back, if that is still ahead. */
function sidebarUsagePoolBackMs(
  account: SidebarUsagePoolAccount,
  nowMs: number,
): number | null {
  if (account.blocked === null || account.availableAt === null) return null;
  const atMs = Date.parse(account.availableAt);
  return Number.isFinite(atMs) && atMs > nowMs ? atMs : null;
}

/**
 * The pool's status line: `2 of 4 can take work · next free 13:40`, or
 * `No account can take work · …` when none can. `next free` is the first
 * time still ahead at which an account that can't take work is back.
 */
export function sidebarUsagePoolStatus(
  pool: SidebarUsagePool,
  nowMs: number,
): string {
  let nextMs: number | null = null;
  for (const account of pool.accounts) {
    const backMs = sidebarUsagePoolBackMs(account, nowMs);
    if (backMs !== null && (nextMs === null || backMs < nextMs)) {
      nextMs = backMs;
    }
  }
  const next = nextMs === null ? null : sidebarUsageClock(nextMs, nowMs);
  const ready =
    pool.ready === 0
      ? 'No account can take work'
      : `${pool.ready} of ${pool.accounts.length} can take work`;
  return next === null ? ready : `${ready} · next free ${next}`;
}

/**
 * What a pool account's row says instead of its share when it can't take
 * work, or when it can but reports no usage yet; null when its share shows.
 */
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
