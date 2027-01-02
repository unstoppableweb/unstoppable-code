import {
  antigravityAccountSnapshotSchema,
  openCodeAccountSnapshotSchema,
} from '@canopy/protocol/remote-control/shell';
import type {
  AgentUsageOverview,
  ProviderUsageSummary,
  UsageFetchErrorKind,
} from '@canopy/desktop-shared/types';
import type { AccountProxyStatus } from '@canopy/desktop-shared/types/account-proxy';
import {
  REMOTE_CONTROL_PROVIDER_USAGE_PROVIDERS,
  type RemoteControlProviderUsageAccount,
  type RemoteControlProviderUsageEntry,
  type RemoteControlProviderUsageProjection,
  type RemoteControlProviderUsageProvider,
} from '@canopy/protocol/remote-control/shell';
import {
  resolveProviderAccountSource,
  type AccountProxyHarness,
} from '@canopy/desktop-shared/lib/account-proxy';
import {
  projectAccountProxyPoolAccounts,
  projectProviderUsageError,
  projectProviderUsageWindows,
  toRemoteControlIsoTimestamp,
} from '@canopy/desktop-shared/lib/account-proxy-usage-projection';
import { classifyUsageFetchErrorMessage } from '@canopy/desktop-shared/lib/usage-fetch-error';
import { getAccountProxyStatus } from '../account-proxy/service';
import { isAiCreditsChosenOverAccountProxy } from '../agents/ai-credits-routing';
import { logMainProcessWarn } from '../lib/main-process-logging';

const PROVIDER_LABELS: Record<RemoteControlProviderUsageProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  copilot: 'Copilot',
};

export interface RemoteControlProviderUsageAccountProxySource {
  readonly status: AccountProxyStatus | null;
  readonly aiCreditsChosen: boolean;
}

function fetchErrorKind(
  summary: ProviderUsageSummary,
): UsageFetchErrorKind | undefined {
  if (summary.errorInfo) {
    return summary.errorInfo.kind;
  }
  if (summary.error) {
    return classifyUsageFetchErrorMessage(summary.error);
  }
  return summary.authState === 'error' ? 'unknown' : undefined;
}

function projectEntry(
  provider: RemoteControlProviderUsageProvider,
  summary: ProviderUsageSummary | undefined,
): RemoteControlProviderUsageEntry {
  if (!summary) {
    return { provider, authState: 'unknown', windows: [] };
  }
  const lastUpdatedAt = toRemoteControlIsoTimestamp(summary.lastUpdatedAt);
  const base = {
    provider,
    ...(lastUpdatedAt === undefined ? {} : { lastUpdatedAt }),
  };
  if (summary.authState === 'unauthenticated') {
    return { ...base, authState: 'unauthenticated', windows: [] };
  }
  const account = {
    ...(provider === 'copilot' && summary.accountLabel
      ? { accountLabel: summary.accountLabel }
      : {}),
    ...(summary.accountEmail ? { accountEmail: summary.accountEmail } : {}),
    ...(summary.subscriptionLabel
      ? { planLabel: summary.subscriptionLabel }
      : {}),
  };
  const errorKind = fetchErrorKind(summary);
  if (errorKind === 'rate_limited') {
    const windows = projectProviderUsageWindows(provider, summary.rateLimits);
    if (windows.length > 0) {
      return { ...base, ...account, authState: 'authenticated', windows };
    }
  }
  if (errorKind !== undefined) {
    return {
      ...base,
      ...account,
      authState: 'error',
      error: {
        ...projectProviderUsageError(errorKind, PROVIDER_LABELS[provider]),
        ...(summary.errorInfo?.copilotRepair && summary.errorInfo.message
          ? { message: summary.errorInfo.message }
          : {}),
      },
      windows: [],
    };
  }
  return {
    ...base,
    ...account,
    authState:
      summary.authState === 'authenticated' ? 'authenticated' : 'unknown',
    windows: projectProviderUsageWindows(provider, summary.rateLimits),
  };
}

function accountProxyHarness(
  provider: RemoteControlProviderUsageProvider,
): AccountProxyHarness | null {
  return provider === 'claude' || provider === 'codex' ? provider : null;
}

export function isRemoteControlProviderUsageServedByAccountProxy(
  provider: RemoteControlProviderUsageProvider,
  source: RemoteControlProviderUsageAccountProxySource,
): source is RemoteControlProviderUsageAccountProxySource & {
  readonly status: AccountProxyStatus;
} {
  const harness = accountProxyHarness(provider);
  return (
    harness !== null &&
    source.status !== null &&
    !source.aiCreditsChosen &&
    resolveProviderAccountSource({
      status: source.status,
      harness,
      aiCreditsRoutingMode: null,
    }) === 'account-proxy'
  );
}

function projectAccounts(
  provider: RemoteControlProviderUsageProvider,
  source: RemoteControlProviderUsageAccountProxySource,
): RemoteControlProviderUsageAccount[] | undefined {
  const harness = accountProxyHarness(provider);
  if (
    harness === null ||
    !isRemoteControlProviderUsageServedByAccountProxy(provider, source)
  ) {
    return undefined;
  }
  return projectAccountProxyPoolAccounts(source.status.accounts, harness);
}

export function projectRemoteControlProviderUsage(
  overview: AgentUsageOverview,
  accountProxy: RemoteControlProviderUsageAccountProxySource,
): RemoteControlProviderUsageProjection {
  return {
    updatedAt: overview.updatedAt,
    ...(overview.openCodeAccounts
      ? {
          openCodeAccounts: openCodeAccountSnapshotSchema.parse(
            overview.openCodeAccounts,
          ),
        }
      : {}),
    ...antigravityAccountField(overview),
    providers: REMOTE_CONTROL_PROVIDER_USAGE_PROVIDERS.filter(
      (provider) =>
        provider !== 'copilot' ||
        overview.providers.some((summary) => summary.provider === 'copilot'),
    ).map((provider) => {
      const entry = projectEntry(
        provider,
        overview.providers.find((summary) => summary.provider === provider),
      );
      const accounts = projectAccounts(provider, accountProxy);
      return accounts === undefined ? entry : { ...entry, accounts };
    }),
  };
}

function antigravityAccountField(
  overview: AgentUsageOverview,
): Pick<RemoteControlProviderUsageProjection, 'antigravityAccount'> {
  if (!overview.antigravityAccount) return {};
  const parsed = antigravityAccountSnapshotSchema.safeParse(
    overview.antigravityAccount,
  );
  return parsed.success ? { antigravityAccount: parsed.data } : {};
}

export async function readRemoteControlProviderUsageAccountProxySource(): Promise<RemoteControlProviderUsageAccountProxySource> {
  let status: AccountProxyStatus | null = null;
  try {
    status = await getAccountProxyStatus({ refresh: false });
  } catch {
    logMainProcessWarn('Provider usage proxy status failed');
  }
  return {
    status,
    aiCreditsChosen: isAiCreditsChosenOverAccountProxy(undefined),
  };
}
