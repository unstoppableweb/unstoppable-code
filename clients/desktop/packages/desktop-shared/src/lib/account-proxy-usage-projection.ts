import {
  REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_LABEL_LENGTH,
  REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_WINDOWS,
  REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNTS,
  type RemoteControlProviderUsageAccount,
  type RemoteControlProviderUsageCredits,
  type RemoteControlProviderUsageError,
  type RemoteControlProviderUsageErrorKind,
  type RemoteControlProviderUsageWindow,
} from '@canopy/protocol/remote-control/shell';
import { subscriptionLabelForPlanType } from '@canopy/protocol/telemetry';
import type { AgentProviderType } from '../types';
import type {
  AccountProxyAccount,
  AccountProxyLimit,
} from '../types/account-proxy';
import type {
  ProviderCreditsSnapshot,
  ProviderRateLimitSnapshot,
  UsageFetchErrorKind,
} from '@canopy/execution-engine/types/observability';
import {
  accountProxyAccountsForHarness,
  type AccountProxyHarness,
} from './account-proxy';
import { buildProviderUsageWindows } from './provider-usage-windows';
import { usageFetchErrorHeadline } from './usage-fetch-error';

const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000;

const LEGACY_LIMITS: Readonly<
  Record<AccountProxyLimit['id'], { label: string; windowDurationMs: number }>
> = {
  'five-hour': { label: '5-hour limit', windowDurationMs: FIVE_HOUR_MS },
  weekly: { label: 'Weekly limit', windowDurationMs: SEVEN_DAY_MS },
};

function finiteNumber(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

export function toRemoteControlIsoTimestamp(
  value: string | number | null | undefined,
): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function projectCredits(
  credits: ProviderCreditsSnapshot | undefined,
  creditsAreCount: boolean,
): RemoteControlProviderUsageCredits | undefined {
  if (!credits) {
    return undefined;
  }
  const spent = finiteNumber(credits.usedUsd);
  const remaining = finiteNumber(credits.remainingUsd);
  const total = finiteNumber(credits.totalUsd);
  if (spent === undefined && remaining === undefined && total === undefined) {
    return undefined;
  }
  return {
    unit: creditsAreCount ? 'credits' : 'usd',
    ...(spent === undefined ? {} : { spent }),
    ...(remaining === undefined ? {} : { remaining }),
    ...(total === undefined ? {} : { total }),
  };
}

export function projectProviderUsageWindows(
  provider: AgentProviderType,
  rateLimits: readonly ProviderRateLimitSnapshot[] | undefined,
): RemoteControlProviderUsageWindow[] {
  const idCounts = new Map<string, number>();
  const bucketsWithCredits = new Set<string>();
  return buildProviderUsageWindows(provider, rateLimits).map(
    (window): RemoteControlProviderUsageWindow => {
      const occurrence = (idCounts.get(window.key) ?? 0) + 1;
      idCounts.set(window.key, occurrence);
      const bucket = window.key.slice(0, window.key.lastIndexOf('-'));
      const credits = bucketsWithCredits.has(bucket)
        ? undefined
        : projectCredits(window.credits, window.creditsAreCount === true);
      if (credits) {
        bucketsWithCredits.add(bucket);
      }
      const usedPercent = finiteNumber(window.usedPercent);
      const resetsAt = toRemoteControlIsoTimestamp(window.resetsAt);
      const windowDurationMs = finiteNumber(window.windowDurationMs);
      return {
        id: occurrence === 1 ? window.key : `${window.key}-${occurrence}`,
        label: window.unlimited
          ? window.title.replace(/ · Unlimited$/, '')
          : window.title,
        ...(window.unlimited ? { unlimited: true } : {}),
        ...(usedPercent === undefined ? {} : { usedPercent }),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(windowDurationMs === undefined || windowDurationMs <= 0
          ? {}
          : { windowDurationMs }),
        ...(credits ? { credits } : {}),
        ...(window.spend ? { spend: window.spend } : {}),
      };
    },
  );
}

export function remoteControlProviderUsageErrorKind(
  kind: UsageFetchErrorKind,
): RemoteControlProviderUsageErrorKind {
  return kind === 'rate_limited' ? 'service' : kind;
}

export function projectProviderUsageError(
  kind: UsageFetchErrorKind,
  providerLabel: string,
): RemoteControlProviderUsageError {
  return {
    kind: remoteControlProviderUsageErrorKind(kind),
    message: usageFetchErrorHeadline(kind, providerLabel),
  };
}

export type AccountProxyUsageProjectionInput = Pick<
  AccountProxyAccount,
  | 'authIndex'
  | 'provider'
  | 'label'
  | 'source'
  | 'planType'
  | 'status'
  | 'availableAt'
  | 'limits'
  | 'usage'
>;

function providerLabel(provider: string): string {
  if (provider === 'claude') return 'Claude';
  if (provider === 'codex') return 'Codex';
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

function planLabel(account: AccountProxyUsageProjectionInput): string | null {
  if (account.source === 'api-key') return 'API key';
  if (account.provider === 'claude' || account.provider === 'codex') {
    return subscriptionLabelForPlanType(account.provider, account.planType);
  }
  return null;
}

function legacyWindows(
  limits: readonly AccountProxyLimit[],
): RemoteControlProviderUsageWindow[] {
  return limits.map((limit): RemoteControlProviderUsageWindow => {
    const legacy = LEGACY_LIMITS[limit.id];
    const usedPercent = finiteNumber(limit.usedPercent);
    const resetsAt = toRemoteControlIsoTimestamp(limit.resetsAt);
    return {
      id: limit.id,
      label: legacy.label,
      ...(usedPercent === undefined ? {} : { usedPercent }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      windowDurationMs: legacy.windowDurationMs,
    };
  });
}

function usageProviderType(provider: string): AgentProviderType | null {
  return provider === 'claude' || provider === 'codex' ? provider : null;
}

export function projectAccountProxyUsageAccount(
  account: AccountProxyUsageProjectionInput,
): RemoteControlProviderUsageAccount {
  const plan = planLabel(account);
  const availableAt = toRemoteControlIsoTimestamp(account.availableAt);
  const identity = {
    id: account.authIndex,
    ...(account.label ? { label: account.label } : {}),
    ...(plan ? { planLabel: plan } : {}),
    ...(account.status === 'sign-in-required'
      ? { status: 'error' as const, signInRequired: true as const }
      : { status: account.status }),
    ...(availableAt === undefined ? {} : { availableAt }),
  };
  const usage = account.usage;
  if (usage === undefined) {
    const windows = legacyWindows(account.limits);
    return {
      ...identity,
      ...(windows.length > 0 ? { usageSource: 'passive' as const } : {}),
      windows,
    };
  }
  const provider = usageProviderType(account.provider);
  const windows =
    provider === null
      ? []
      : projectProviderUsageWindows(provider, usage.rateLimits);
  const lastUpdatedAt = toRemoteControlIsoTimestamp(usage.lastUpdatedAt);
  const retryAt = toRemoteControlIsoTimestamp(usage.retryAt);
  return {
    ...identity,
    usageSource: usage.source,
    ...(lastUpdatedAt === undefined ? {} : { lastUpdatedAt }),
    ...(usage.errorInfo
      ? {
          error: projectProviderUsageError(
            usage.errorInfo.kind,
            providerLabel(account.provider),
          ),
        }
      : {}),
    ...(retryAt === undefined ? {} : { retryAt }),
    windows,
  };
}

function withoutFileLabel(account: AccountProxyAccount): AccountProxyAccount {
  const label = account.label.trim();
  return label.length === 0 ||
    label === account.authIndex ||
    (account.fileName !== null &&
      (label === account.fileName ||
        label === account.fileName.split(/[\\/]/).pop()))
    ? { ...account, label: '' }
    : account;
}

function boundLabel(label: string | undefined): string | undefined {
  return label === undefined
    ? undefined
    : label.slice(0, REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_LABEL_LENGTH);
}

function boundForWire(
  account: RemoteControlProviderUsageAccount,
): RemoteControlProviderUsageAccount {
  const label = boundLabel(account.label);
  const planLabel = boundLabel(account.planLabel);
  return {
    ...account,
    ...(label === undefined ? {} : { label }),
    ...(planLabel === undefined ? {} : { planLabel }),
    windows: account.windows.slice(
      0,
      REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_WINDOWS,
    ),
  };
}

export function projectAccountProxyPoolAccounts(
  accounts: readonly AccountProxyAccount[],
  harness: AccountProxyHarness,
): RemoteControlProviderUsageAccount[] {
  const seen = new Set<string>();
  const projected: RemoteControlProviderUsageAccount[] = [];
  for (const account of accountProxyAccountsForHarness(accounts, harness)) {
    if (projected.length >= REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNTS) break;
    if (seen.has(account.authIndex)) continue;
    seen.add(account.authIndex);
    projected.push(
      boundForWire(projectAccountProxyUsageAccount(withoutFileLabel(account))),
    );
  }
  return projected;
}
