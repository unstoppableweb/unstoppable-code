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

export interface SidebarUsageSourceWindow {
  readonly key: string;
  readonly title: string;
  readonly unlimited?: boolean;
  readonly usedPercent?: number;
  readonly resetsAt?: string | number;
  readonly creditsAreCount?: boolean;
  readonly credits?: { readonly remainingUsd?: number };
}

export interface SidebarUsageSource {
  readonly provider: ModelCatalogProvider;
  readonly authState: ProviderAuthState;
  readonly errorKind?: UsageFetchErrorKind | null;
  readonly accountLabel?: string | null;
  readonly planLabel?: string | null;
  readonly hasReportedLimits: boolean;
  readonly windows: readonly SidebarUsageSourceWindow[];
  readonly lastUpdatedAt?: string;
  readonly proxied?: boolean;
  readonly proxyAccounts?: readonly RemoteControlProviderUsageAccount[];
  readonly proxyRouting?: string | null;
  readonly signedOut?: boolean;
}

export interface SidebarUsageSnapshot {
  readonly accounts: readonly SidebarUsageAccount[];
  readonly updatedAt: string | null;
}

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

const ACCOUNT_WIDE_WINDOW_ID =
  /^(?:five[_-]hour|session|seven_day|weekly|weekly_all|codex)(?:-(?:primary|secondary))?$/;

function sidebarUsagePoolAccountReading(
  provider: string,
  account: RemoteControlProviderUsageAccount,
): Pick<SidebarUsagePoolAccount, 'usedPercent' | 'limit' | 'availableAt'> {
  const availableAt = account.availableAt ?? null;
  const [tightest] = account.windows
    .flatMap((window) =>
      window.unlimited === true ||
      isClaudeExtraUsageWindow(provider, window.id) ||
      window.usedPercent === undefined ||
      !Number.isFinite(window.usedPercent)
        ? []
        : [
            {
              usedPercent: Math.min(100, Math.max(0, window.usedPercent)),
              accountWide: ACCOUNT_WIDE_WINDOW_ID.test(window.id),
              title: window.label,
              resetsAt: window.resetsAt ?? null,
              resetMs: Date.parse(window.resetsAt ?? '') || 0,
            },
          ],
    )
    .sort(
      (a, b) =>
        b.usedPercent - a.usedPercent ||
        Number(b.accountWide) - Number(a.accountWide) ||
        b.resetMs - a.resetMs,
    );
  if (!tightest) return { usedPercent: null, limit: null, availableAt };
  const { usedPercent, accountWide, title, resetsAt, resetMs } = tightest;
  const heldUntilReset =
    accountWide &&
    usedPercent === 100 &&
    resetMs > (Date.parse(availableAt ?? '') || 0);
  return {
    usedPercent,
    limit: { title, resetsAt },
    availableAt: heldUntilReset ? resetsAt : availableAt,
  };
}

function sidebarUsagePool(
  source: SidebarUsageSource,
  name: string,
  proxyAccounts: readonly RemoteControlProviderUsageAccount[],
): { pool: SidebarUsagePool; readAt: string | null } {
  const accounts: SidebarUsagePoolAccount[] = [];
  let totalLeft = 0;
  let counted = 0;
  let readings = 0;
  let ready = 0;
  let readAt: string | null = null;
  let readAtMs = Number.POSITIVE_INFINITY;
  for (const account of proxyAccounts) {
    const { usedPercent, limit, availableAt } = sidebarUsagePoolAccountReading(
      source.provider,
      account,
    );
    const blocked = sidebarUsagePoolBlock(account, usedPercent);
    if (blocked === null) ready += 1;
    if (blocked === 'cooling') {
      counted += 1;
    } else if (blocked === null && usedPercent !== null) {
      totalLeft += 100 - usedPercent;
      counted += 1;
      readings += 1;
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
      limit,
      blocked,
      availableAt,
    });
  }
  return {
    pool: {
      usedPercent:
        counted === 0 || (ready > 0 && readings === 0)
          ? null
          : 100 - Math.round(totalLeft / counted),
      ready,
      accounts,
      routing: source.proxyRouting ?? null,
    },
    readAt,
  };
}

function stalestReadAt(
  current: { at: string | null; ms: number },
  candidate: string | null | undefined,
): { at: string | null; ms: number } {
  const ms = candidate ? Date.parse(candidate) : Number.NaN;
  return Number.isFinite(ms) && ms < current.ms
    ? { at: candidate ?? null, ms }
    : current;
}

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
        ...(readAt ? { updatedAt: readAt } : {}),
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
    const credits = source.windows.find(
      (window) =>
        window.creditsAreCount && Number.isFinite(window.credits?.remainingUsd),
    )?.credits?.remainingUsd;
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
      ...(source.lastUpdatedAt ? { updatedAt: source.lastUpdatedAt } : {}),
      ...(status === 'connected' && credits !== undefined
        ? { remainingCredits: credits }
        : {}),
      limits,
      issue: sidebarUsageIssue(source),
    });
    if (limits.length > 0) read = stalestReadAt(read, source.lastUpdatedAt);
  }
  return { accounts, updatedAt: read.at };
}

function isClaudeExtraUsageWindow(provider: string, id: string): boolean {
  return provider === 'claude' && id.startsWith('extra_usage-');
}

export function sidebarUsageSourcesFromProjection(
  projection: RemoteControlProviderUsageProjection,
): SidebarUsageSource[] {
  return projection.providers.map((entry): SidebarUsageSource => ({
    provider: entry.provider,
    authState: entry.authState,
    errorKind: entry.error?.kind ?? null,
    accountLabel: entry.accountLabel ?? entry.accountEmail ?? null,
    planLabel: entry.planLabel ?? null,
    hasReportedLimits: entry.windows.length > 0,
    windows: entry.windows
      .filter((window) => !isClaudeExtraUsageWindow(entry.provider, window.id))
      .map((window) => ({
        key: window.id,
        title: window.label,
        ...(window.credits?.unit === 'credits' &&
        window.credits.remaining !== undefined
          ? {
              creditsAreCount: true,
              credits: { remainingUsd: window.credits.remaining },
            }
          : {}),
        ...(window.unlimited === true ? { unlimited: true } : {}),
        ...(window.usedPercent === undefined
          ? {}
          : { usedPercent: window.usedPercent }),
        ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
      })),
    ...(entry.lastUpdatedAt === undefined
      ? {}
      : { lastUpdatedAt: entry.lastUpdatedAt }),
    proxied: entry.accounts !== undefined,
    ...(entry.accounts === undefined ? {} : { proxyAccounts: entry.accounts }),
  }));
}
