import type {
  ProviderAuthState,
  UsageFetchErrorKind,
} from '@canopy/protocol/observability';
import type { ModelCatalogProvider } from '@canopy/protocol/models';
import type {
  RemoteControlProviderUsageAccount,
  RemoteControlProviderUsageProjection,
} from '@canopy/protocol/remote-control/shell';
import {
  getModelCatalogProviderLabel,
  usagePlanLabel,
} from '@canopy/ui-shared';
import type {
  SidebarUsageAccount,
  SidebarUsageAccountStatus,
  SidebarUsageIssue,
  SidebarUsageLimit,
  SidebarUsagePool,
  SidebarUsagePoolAccount,
  SidebarUsagePoolBlock,
} from './sidebar-account-usage';

/** One limit as the host read it, before the sidebar picks what it shows. */
export interface SidebarUsageSourceWindow {
  readonly key: string;
  readonly title: string;
  readonly unlimited?: boolean;
  readonly usedPercent?: number;
  readonly resetsAt?: string | number;
}

/**
 * One provider's usage as a host holds it (CAN-10864): the desktop's usage
 * summary or a paired computer's projection entry, reduced to the facts the
 * sidebar's account row is derived from.
 */
export interface SidebarUsageSource {
  readonly provider: ModelCatalogProvider;
  readonly authState: ProviderAuthState;
  /** The latest failed read's kind, when there was one. */
  readonly errorKind?: UsageFetchErrorKind | null;
  /** The signed-in account (an email or label). */
  readonly accountLabel?: string | null;
  /** The plan as the provider names it (`Claude Max 20x`). */
  readonly planLabel?: string | null;
  /** The provider reported limits, whether or not any is shown. */
  readonly hasReportedLimits: boolean;
  /** The plan limits the sidebar may show, titled as the Usage page titles them. */
  readonly windows: readonly SidebarUsageSourceWindow[];
  readonly lastUpdatedAt?: string;
  /** The harness runs through the account proxy. */
  readonly proxied?: boolean;
  /**
   * The proxy's accounts for this harness as both hosts hold them, while
   * `proxied`. Absent or empty: logo only.
   */
  readonly proxyAccounts?: readonly RemoteControlProviderUsageAccount[];
  /** How the proxy picks an account (`Round robin`), when the host knows. */
  readonly proxyRouting?: string | null;
  /** A live sign-in check says the account is signed out. */
  readonly signedOut?: boolean;
}

export interface SidebarUsageSnapshot {
  readonly accounts: readonly SidebarUsageAccount[];
  /** When the stalest number shown was read. */
  readonly updatedAt: string | null;
}

/**
 * Whether the sidebar lists this account, and how. A rejected sign-in
 * (`auth` error) of an account that was connected here needs reconnecting.
 * Cursor reports a never-connected CLI the same way but with no account
 * behind it, so that stays hidden like any signed-out provider. Any other
 * error keeps a signed-in account connected with its last numbers.
 */
function sidebarUsageStatus(
  source: SidebarUsageSource,
): SidebarUsageAccountStatus | null {
  const knownAccount = Boolean(source.accountLabel) || source.hasReportedLimits;
  if (source.errorKind === 'auth') {
    return source.authState === 'authenticated' ||
      source.authState === 'error' ||
      knownAccount
      ? 'needs-reconnect'
      : null;
  }
  if (source.authState === 'authenticated') return 'connected';
  return source.authState === 'error' && knownAccount ? 'connected' : null;
}

/**
 * A read that failed for a passing reason, as the Usage page's notice names
 * it: a rate limit pauses usage checks; other failures leave usage
 * unavailable. A plan that reports no usage is not a problem.
 */
function sidebarUsageIssue(
  source: SidebarUsageSource,
): SidebarUsageIssue | null {
  switch (source.errorKind) {
    case 'rate_limited':
      return 'paused';
    case 'network':
    case 'service':
    case 'unknown':
      return 'unavailable';
    default:
      return null;
  }
}

/** Limits with a known, finite share. */
function sidebarUsageLimits(source: SidebarUsageSource): SidebarUsageLimit[] {
  return source.windows.flatMap((window): SidebarUsageLimit[] =>
    window.unlimited === true ||
    window.usedPercent === undefined ||
    !Number.isFinite(window.usedPercent)
      ? []
      : [
          {
            key: window.key,
            title: window.title,
            usedPercent: window.usedPercent,
            ...(window.resetsAt === undefined
              ? {}
              : { resetsAt: window.resetsAt }),
          },
        ],
  );
}

/**
 * Why a pool account can't take work, or null when it can: an active
 * account, or a refreshing one whose usage is known (CAN-10871).
 */
function sidebarUsagePoolBlock(
  account: RemoteControlProviderUsageAccount,
  usedPercent: number | null,
): SidebarUsagePoolBlock | null {
  if (account.signInRequired === true) return 'login';
  switch (account.status) {
    case 'active':
      return null;
    case 'refreshing':
      return usedPercent === null ? 'refreshing' : null;
    case 'cooling':
      return 'cooling';
    case 'disabled':
      return 'off';
    case 'error':
      return 'error';
    case 'pending':
      return 'pending';
  }
}

/** A pool account's highest share, as its own chip would show it, within 0–100. */
function sidebarUsagePoolAccountPercent(
  provider: string,
  account: RemoteControlProviderUsageAccount,
): number | null {
  let highest: number | null = null;
  for (const window of account.windows) {
    if (
      window.unlimited === true ||
      isClaudeExtraUsageWindow(provider, window.id) ||
      window.usedPercent === undefined ||
      !Number.isFinite(window.usedPercent)
    ) {
      continue;
    }
    if (highest === null || window.usedPercent > highest) {
      highest = window.usedPercent;
    }
  }
  return highest === null ? null : Math.min(100, Math.max(0, highest));
}

/**
 * An account proxy pool as one account's numbers (CAN-10871). Each account
 * counts at its highest share; one that can't take work counts 100. An
 * active account with no usage yet counts in the pool but not the average:
 * its usage is unknown, not 0%. Every account weighs the same.
 */
function sidebarUsagePool(
  source: SidebarUsageSource,
  name: string,
  proxyAccounts: readonly RemoteControlProviderUsageAccount[],
): { pool: SidebarUsagePool; readAt: string | null } {
  const accounts: SidebarUsagePoolAccount[] = [];
  let total = 0;
  let counted = 0;
  let ready = 0;
  let readAt: string | null = null;
  let readAtMs = Number.POSITIVE_INFINITY;
  for (const account of proxyAccounts) {
    const usedPercent = sidebarUsagePoolAccountPercent(
      source.provider,
      account,
    );
    const blocked = sidebarUsagePoolBlock(account, usedPercent);
    if (blocked === null) ready += 1;
    if (blocked !== null) {
      total += 100;
      counted += 1;
    } else if (usedPercent !== null) {
      total += usedPercent;
      counted += 1;
      // Only shares in the average date the numbers shown.
      const accountReadAtMs =
        account.lastUpdatedAt === undefined
          ? Number.NaN
          : Date.parse(account.lastUpdatedAt);
      if (Number.isFinite(accountReadAtMs) && accountReadAtMs < readAtMs) {
        readAtMs = accountReadAtMs;
        readAt = account.lastUpdatedAt ?? null;
      }
    }
    accounts.push({
      key: account.id,
      label: account.label?.trim() ? account.label : null,
      plan: usagePlanLabel(name, account.planLabel),
      usedPercent,
      blocked,
      availableAt: account.availableAt ?? null,
    });
  }
  return {
    pool: {
      usedPercent: counted === 0 ? null : Math.round(total / counted),
      ready,
      accounts,
      routing: source.proxyRouting ?? null,
    },
    readAt,
  };
}

/** The earlier of two read times, either possibly missing. */
function stalestReadAt(
  current: { at: string | null; ms: number },
  candidate: string | null | undefined,
): { at: string | null; ms: number } {
  const ms = candidate ? Date.parse(candidate) : Number.NaN;
  return Number.isFinite(ms) && ms < current.ms
    ? { at: candidate ?? null, ms }
    : current;
}

/**
 * The sidebar account row's connected accounts (CAN-10774), in the order the
 * host lists its providers. The one place desktop and web derive them
 * (CAN-10864). A harness running through the account proxy shows its pool
 * as one account with the pool's used share (CAN-10871), or its logo only
 * while the host lists no proxy account.
 * A connected account whose live sign-in check says signed out needs logging
 * in, as the Usage page's account row says.
 */
export function buildSidebarAccountUsage(
  sources: readonly SidebarUsageSource[],
): SidebarUsageSnapshot {
  const accounts: SidebarUsageAccount[] = [];
  let read: { at: string | null; ms: number } = {
    at: null,
    ms: Number.POSITIVE_INFINITY,
  };
  for (const source of sources) {
    const name = getModelCatalogProviderLabel(source.provider);
    if (source.proxied === true) {
      const proxyAccounts = source.proxyAccounts ?? [];
      if (proxyAccounts.length === 0) {
        accounts.push({
          key: source.provider,
          provider: source.provider,
          name,
          plan: 'Proxy',
          status: 'connected',
          limits: [],
          note: 'Runs through the account proxy',
        });
        continue;
      }
      const { pool, readAt } = sidebarUsagePool(source, name, proxyAccounts);
      accounts.push({
        key: source.provider,
        provider: source.provider,
        name,
        plan: 'Proxy',
        status: 'connected',
        limits: [],
        pool,
      });
      read = stalestReadAt(read, readAt);
      continue;
    }
    const snapshotStatus = sidebarUsageStatus(source);
    if (snapshotStatus === null) continue;
    const status =
      source.signedOut === true ? 'needs-reconnect' : snapshotStatus;
    const limits = status === 'connected' ? sidebarUsageLimits(source) : [];
    accounts.push({
      key: source.provider,
      provider: source.provider,
      name,
      plan:
        status === 'connected'
          ? usagePlanLabel(name, source.planLabel ?? undefined)
          : null,
      accountLabel: source.accountLabel ?? null,
      status,
      limits,
      issue: sidebarUsageIssue(source),
    });
    if (limits.length > 0) read = stalestReadAt(read, source.lastUpdatedAt);
  }
  // No numbers shown, no "Updated" line about them.
  return { accounts, updatedAt: read.at };
}

/**
 * Claude's Extra usage is overage funding, not a plan limit, so the sidebar
 * leaves it out as the desktop's `subscriptionUsageLimits` does. The desktop
 * keys its windows `<limit id>-<slot>`, numbering repeats.
 */
function isClaudeExtraUsageWindow(provider: string, id: string): boolean {
  return provider === 'claude' && id.startsWith('extra_usage-');
}

/**
 * A paired computer's usage projection as sidebar sources (CAN-10864). The
 * computer already normalized each window; an entry carrying the account
 * proxy's accounts runs through the proxy. The projection names no routing
 * strategy, so web shows none.
 */
export function sidebarUsageSourcesFromProjection(
  projection: RemoteControlProviderUsageProjection,
): SidebarUsageSource[] {
  return projection.providers.map(
    (entry): SidebarUsageSource => ({
      provider: entry.provider,
      authState: entry.authState,
      errorKind: entry.error?.kind ?? null,
      accountLabel: entry.accountLabel ?? entry.accountEmail ?? null,
      planLabel: entry.planLabel ?? null,
      hasReportedLimits: entry.windows.length > 0,
      windows: entry.windows
        .filter(
          (window) => !isClaudeExtraUsageWindow(entry.provider, window.id),
        )
        .map((window) => ({
          key: window.id,
          title: window.label,
          ...(window.unlimited === true ? { unlimited: true } : {}),
          ...(window.usedPercent === undefined
            ? {}
            : { usedPercent: window.usedPercent }),
          ...(window.resetsAt === undefined
            ? {}
            : { resetsAt: window.resetsAt }),
        })),
      ...(entry.lastUpdatedAt === undefined
        ? {}
        : { lastUpdatedAt: entry.lastUpdatedAt }),
      proxied: entry.accounts !== undefined,
      ...(entry.accounts === undefined
        ? {}
        : { proxyAccounts: entry.accounts }),
    }),
  );
}
