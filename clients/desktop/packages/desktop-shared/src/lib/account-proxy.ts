import {
  ACCOUNT_PROXY_MIN_MAJOR_VERSION,
  type AccountProxyAccount,
  type AccountProxyAccountStatus,
  type AccountProxyLimit,
  type AccountProxyUsageSnapshot,
  type AccountProxyRouting,
  type AccountProxyRoutingStrategy,
  type AccountProxyStatus,
} from '../types/account-proxy';
import { ACCOUNT_PROXY_SETTINGS_REFERENCE } from '@canopy/protocol/auth-recovery';
import type { ProviderRateLimitSnapshot } from '@canopy/execution-engine/types/observability';
import {
  isOllamaModel,
  type AgentProviderType,
  type AiCreditsRoutingMode,
} from '../types';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value.trim() : '';
}

function timeField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'string') return Number.NaN;
  return Date.parse(value);
}

export {
  isAccountProxyRoutingStrategy,
  normalizeAccountProxyUrl,
} from '@canopy/protocol/preferences';
export type { AccountProxyUrlResult } from '@canopy/protocol/preferences';

export function parseAccountProxyVersion(
  header: string | null | undefined,
): { readonly raw: string; readonly major: number } | null {
  const raw = header?.trim() ?? '';
  const match = /^v?(\d+)\.\d+(?:\.\d+)?/.exec(raw);
  if (!match?.[1]) return null;
  return { raw: raw.replace(/^v/, ''), major: Number(match[1]) };
}

export function isSupportedAccountProxyVersion(major: number): boolean {
  return major >= ACCOUNT_PROXY_MIN_MAJOR_VERSION;
}

const AUTH_INDEX_PATTERN = /^[a-f0-9]{8,64}$/i;

export function parseAccountProxyTraceId(
  header: string | null | undefined,
): { readonly authIndex: string; readonly requestId: string } | null {
  const match = /^(\d{14})-([a-f0-9]+)-(.+)$/i.exec(header?.trim() ?? '');
  const authIndex = match?.[2];
  const requestId = match?.[3];
  if (!authIndex || !requestId || !AUTH_INDEX_PATTERN.test(authIndex)) {
    return null;
  }
  return { authIndex: authIndex.toLowerCase(), requestId };
}

export { accountProxyAccountKey } from './account-proxy-key';

function signalNumber(
  signals: Record<string, unknown>,
  name: string,
): number | null {
  const normalizedName = name.toLowerCase();
  const entry = Object.entries(signals).find(
    ([key]) => key.toLowerCase() === normalizedName,
  );
  const value = entry?.[1];
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function secondsToMs(value: number | null): number | null {
  return value === null || value <= 0 ? null : value * 1000;
}

const CLAUDE_WINDOWS = [
  { id: 'five-hour', prefix: 'anthropic-ratelimit-unified-5h-' },
  { id: 'weekly', prefix: 'anthropic-ratelimit-unified-7d-' },
] as const;

function codexWindowId(minutes: number | null): AccountProxyLimit['id'] | null {
  if (minutes === null) return null;
  if (minutes <= 6 * 60) return 'five-hour';
  if (minutes >= 6 * 24 * 60) return 'weekly';
  return null;
}

interface ParsedAccountProxyLimit {
  readonly limit: AccountProxyLimit;
  readonly windowDurationMins?: number;
  readonly codexWindow?: 'primary' | 'secondary';
}

function parseAccountProxyQuotaLimits(
  provider: string,
  quota: unknown,
): ParsedAccountProxyLimit[] {
  if (!isRecord(quota) || !isRecord(quota.signals)) return [];
  const signals = quota.signals;
  const observedAt = timeField(quota, 'observed_at');
  const limits: ParsedAccountProxyLimit[] = [];

  if (provider === 'claude') {
    for (const window of CLAUDE_WINDOWS) {
      const utilization = signalNumber(signals, `${window.prefix}utilization`);
      if (utilization === null) continue;
      const resetsAt = secondsToMs(
        signalNumber(signals, `${window.prefix}reset`),
      );
      limits.push({
        limit: {
          id: window.id,
          usedPercent: clampPercent(utilization * 100),
          resetsAt,
        },
        windowDurationMins: window.id === 'five-hour' ? 5 * 60 : 7 * 24 * 60,
      });
    }
  } else if (provider === 'codex') {
    for (const window of ['primary', 'secondary'] as const) {
      const used = signalNumber(signals, `x-codex-${window}-used-percent`);
      const windowDurationMins = signalNumber(
        signals,
        `x-codex-${window}-window-minutes`,
      );
      const id =
        codexWindowId(windowDurationMins) ??
        (window === 'primary' ? 'five-hour' : 'weekly');
      if (used === null || limits.some((limit) => limit.limit.id === id)) {
        continue;
      }
      const resetAt = secondsToMs(
        signalNumber(signals, `x-codex-${window}-reset-at`),
      );
      const resetAfter = signalNumber(
        signals,
        `x-codex-${window}-reset-after-seconds`,
      );
      limits.push({
        limit: {
          id,
          usedPercent: clampPercent(used),
          resetsAt:
            resetAt ??
            (resetAfter !== null && Number.isFinite(observedAt)
              ? observedAt + resetAfter * 1000
              : null),
        },
        ...(windowDurationMins !== null && windowDurationMins > 0
          ? { windowDurationMins }
          : {}),
      });
    }
  }
  return limits;
}

export function parseAccountProxyLimits(
  provider: string,
  quota: unknown,
  nowMs: number,
): AccountProxyLimit[] {
  return parseAccountProxyQuotaLimits(provider, quota)
    .map(({ limit }) => limit)
    .filter((limit) => limit.resetsAt === null || limit.resetsAt > nowMs);
}

function epochMsToIsoString(value: number): string | undefined {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function accountProxyLimitName(id: AccountProxyLimit['id']): string {
  return id === 'five-hour' ? '5-hour window' : '7-day window';
}

function parseCodexPassiveQuotaLimits(
  quota: unknown,
): ParsedAccountProxyLimit[] {
  if (!isRecord(quota) || !isRecord(quota.signals)) return [];
  const signals = quota.signals;
  const observedAt = timeField(quota, 'observed_at');
  const limits: ParsedAccountProxyLimit[] = [];
  for (const window of ['primary', 'secondary'] as const) {
    const used = signalNumber(signals, `x-codex-${window}-used-percent`);
    if (used === null) continue;
    const windowDurationMins = signalNumber(
      signals,
      `x-codex-${window}-window-minutes`,
    );
    const id =
      codexWindowId(windowDurationMins) ??
      (window === 'primary' ? 'five-hour' : 'weekly');
    const resetAt = secondsToMs(
      signalNumber(signals, `x-codex-${window}-reset-at`),
    );
    const resetAfter = signalNumber(
      signals,
      `x-codex-${window}-reset-after-seconds`,
    );
    limits.push({
      limit: {
        id,
        usedPercent: clampPercent(used),
        resetsAt:
          resetAt ??
          (resetAfter !== null && Number.isFinite(observedAt)
            ? observedAt + resetAfter * 1000
            : null),
      },
      codexWindow: window,
      ...(windowDurationMins !== null && windowDurationMins > 0
        ? { windowDurationMins }
        : {}),
    });
  }
  return limits;
}

export function parseAccountProxyPassiveUsage(
  provider: string,
  quota: unknown,
): AccountProxyUsageSnapshot | undefined {
  if (!isRecord(quota)) return undefined;
  const parsedLimits =
    provider === 'codex'
      ? parseCodexPassiveQuotaLimits(quota)
      : parseAccountProxyQuotaLimits(provider, quota);
  if (parsedLimits.length === 0) return undefined;

  const observedAt = timeField(quota, 'observed_at');
  const lastUpdatedAt = Number.isFinite(observedAt)
    ? epochMsToIsoString(observedAt)
    : undefined;
  const rateLimits: ProviderRateLimitSnapshot[] = parsedLimits.map(
    ({ limit, windowDurationMins, codexWindow }) => {
      const resetsAt =
        limit.resetsAt === null
          ? undefined
          : epochMsToIsoString(limit.resetsAt);
      const usageWindow = {
        usedPercent: limit.usedPercent,
        ...(resetsAt ? { resetsAt } : {}),
        ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
      };
      return {
        limitId: codexWindow ?? limit.id,
        limitName: codexWindow ? 'Codex' : accountProxyLimitName(limit.id),
        ...(codexWindow === 'secondary'
          ? { secondary: usageWindow }
          : { primary: usageWindow }),
      };
    },
  );

  return {
    rateLimits,
    source: 'passive',
    ...(lastUpdatedAt ? { lastUpdatedAt } : {}),
  };
}

function credentialCooldownEnd(
  entry: Record<string, unknown>,
  nowMs: number,
): number | null {
  const ends: number[] = [];
  const cooldowns = entry.cooldowns;
  if (Array.isArray(cooldowns)) {
    for (const cooldown of cooldowns) {
      if (!isRecord(cooldown) || cooldown.scope !== 'credential') continue;
      const retryAt = timeField(cooldown, 'retry_at');
      if (retryAt > nowMs) ends.push(retryAt);
    }
  }
  if (entry.unavailable === true) {
    const nextRetry = timeField(entry, 'next_retry_after');
    if (nextRetry > nowMs) ends.push(nextRetry);
  }
  return ends.length > 0 ? Math.min(...ends) : null;
}

function credentialStatus(
  entry: Record<string, unknown>,
  availableAt: number | null,
): AccountProxyAccountStatus {
  const status = stringField(entry, 'status');
  if (entry.disabled === true || status === 'disabled') return 'disabled';
  if (entry.requires_sign_in === true || entry.next_action === 'sign_in')
    return 'sign-in-required';
  if (availableAt !== null) return 'cooling';
  if (status === 'refreshing') return 'refreshing';
  if (status === 'pending') return 'pending';
  if (status === 'error') return 'error';
  return 'active';
}

function planTypeOf(entry: Record<string, unknown>): string | null {
  const idToken = entry.id_token;
  if (isRecord(idToken)) {
    const plan = stringField(idToken, 'plan_type');
    if (plan) return plan;
  }
  return null;
}

export function parseAccountProxyCredentials(
  body: unknown,
  nowMs: number,
): AccountProxyAccount[] {
  if (!isRecord(body) || !Array.isArray(body.files)) return [];
  const accounts: AccountProxyAccount[] = [];
  for (const entry of body.files) {
    if (!isRecord(entry)) continue;
    const authIndex = stringField(entry, 'auth_index').toLowerCase();
    const provider = (
      stringField(entry, 'provider') || stringField(entry, 'type')
    ).toLowerCase();
    if (!AUTH_INDEX_PATTERN.test(authIndex) || !provider) continue;
    const availableAt = credentialCooldownEnd(entry, nowMs);
    const quota = entry.quota;
    accounts.push({
      authIndex,
      provider,
      label:
        stringField(entry, 'email') ||
        stringField(entry, 'label') ||
        stringField(entry, 'account') ||
        stringField(entry, 'name'),
      source: 'sign-in',
      fileName: stringField(entry, 'name') || null,
      planType: planTypeOf(entry),
      status: credentialStatus(entry, availableAt),
      statusMessage: stringField(entry, 'status_message') || null,
      availableAt,
      limits: parseAccountProxyLimits(provider, quota, nowMs),
    });
  }
  return accounts;
}

const CONFIG_KEY_PROVIDERS: Readonly<Record<string, string>> = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  vertex: 'vertex',
  xai: 'xai',
  kimi: 'kimi',
  'openai-compatibility': 'openai',
};

export function parseAccountProxyConfigAccounts(
  body: unknown,
): AccountProxyAccount[] {
  if (!isRecord(body) || !isRecord(body['api-keys'])) return [];
  const accounts: AccountProxyAccount[] = [];
  for (const [section, groups] of Object.entries(body['api-keys'])) {
    const provider = CONFIG_KEY_PROVIDERS[section] ?? section;
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, groupIndex) => {
      if (!isRecord(group) || !Array.isArray(group.keys)) return;
      const name =
        stringField(group, 'name') || `${section} ${String(groupIndex + 1)}`;
      const keys = group.keys.filter(isRecord);
      keys.forEach((key, keyIndex) => {
        const authIndex = stringField(key, 'auth_index').toLowerCase();
        if (!AUTH_INDEX_PATTERN.test(authIndex)) return;
        accounts.push({
          authIndex,
          provider,
          label:
            keys.length > 1 ? `${name} · key ${String(keyIndex + 1)}` : name,
          source: 'api-key',
          fileName: null,
          planType: null,
          status: key.disabled === true ? 'disabled' : 'active',
          statusMessage: null,
          availableAt: null,
          limits: [],
        });
      });
    });
  }
  return accounts;
}

function parseRoutingStrategy(value: string): AccountProxyRoutingStrategy {
  switch (value.toLowerCase()) {
    case 'weighted-round-robin':
    case 'weightedroundrobin':
    case 'wrr':
      return 'weighted-round-robin';
    case 'fill-first':
    case 'fillfirst':
    case 'ff':
      return 'fill-first';
    default:
      return 'round-robin';
  }
}

export function parseAccountProxyRouting(body: unknown): AccountProxyRouting {
  const routing = isRecord(body) && isRecord(body.routing) ? body.routing : {};
  const affinity = routing['session-affinity'];
  return {
    strategy: parseRoutingStrategy(stringField(routing, 'strategy')),
    sessionAffinity: typeof affinity === 'boolean' ? affinity : false,
  };
}

export function sortAccountProxyAccounts(
  accounts: readonly AccountProxyAccount[],
): AccountProxyAccount[] {
  const seen = new Set<string>();
  return [...accounts]
    .filter((account) => {
      if (seen.has(account.authIndex)) return false;
      seen.add(account.authIndex);
      return true;
    })
    .sort(
      (a, b) =>
        (a.source === b.source ? 0 : a.source === 'sign-in' ? -1 : 1) ||
        a.provider.localeCompare(b.provider) ||
        a.label.localeCompare(b.label),
    );
}

export function isAccountProxyAccountReady(
  account: AccountProxyAccount,
): boolean {
  return account.status === 'active' || account.status === 'refreshing';
}

export function canSignInAccountProxyAccountHere(
  account: AccountProxyAccount,
  connectionKind: string | undefined,
): boolean {
  return (
    account.status === 'sign-in-required' &&
    account.source === 'sign-in' &&
    connectionKind === 'local' &&
    (account.provider === 'claude' || account.provider === 'codex')
  );
}

export type AccountProxyHarness = 'claude' | 'codex';

const HARNESS_PROVIDERS: Readonly<
  Record<AccountProxyHarness, ReadonlySet<string>>
> = {
  claude: new Set(['claude']),
  codex: new Set(['codex']),
};

export function countReadyAccountProxyAccounts(
  accounts: readonly AccountProxyAccount[],
  harness: AccountProxyHarness,
): number {
  return accountProxyAccountsForHarness(accounts, harness).filter(
    isAccountProxyAccountReady,
  ).length;
}

export function accountProxyAccountsForHarness(
  accounts: readonly AccountProxyAccount[],
  harness: AccountProxyHarness,
): AccountProxyAccount[] {
  const providers = HARNESS_PROVIDERS[harness];
  return accounts.filter((account) => providers.has(account.provider));
}

export type ProviderAccountSource = 'native' | 'account-proxy';

function isLocalConnectionServing(status: AccountProxyStatus): boolean {
  const connection = status.connection;
  if (connection?.kind !== 'local') return true;
  if (status.local.phase !== 'running' || status.local.port === null) {
    return false;
  }
  try {
    return new URL(connection.url).port === String(status.local.port);
  } catch {
    return false;
  }
}

function isProxyRoutingHarness(
  status: AccountProxyStatus | null,
  harness: AccountProxyHarness,
): boolean {
  if (
    !status?.available ||
    !status.connection ||
    status.state !== 'connected' ||
    status.error
  ) {
    return false;
  }
  if (!(harness === 'claude' ? status.routeClaude : status.routeCodex)) {
    return false;
  }
  return isLocalConnectionServing(status);
}

export function resolveProviderAccountSource(input: {
  readonly status: AccountProxyStatus | null;
  readonly harness: AccountProxyHarness;
  readonly aiCreditsRoutingMode: AiCreditsRoutingMode | null;
}): ProviderAccountSource {
  if (
    aiCreditsOutrankAccountProxy({
      chatChoseAiCredits: false,
      routingMode: input.aiCreditsRoutingMode,
    })
  ) {
    return 'native';
  }
  return isProxyRoutingHarness(input.status, input.harness)
    ? 'account-proxy'
    : 'native';
}

export function accountProxyHarnessForChat(input: {
  readonly providerType: AgentProviderType | undefined;
  readonly model: string | undefined;
}): AccountProxyHarness | null {
  if (input.providerType !== 'claude' && input.providerType !== 'codex') {
    return null;
  }
  if (isOllamaModel(input.model) || isGatewayOnlyModel(input.model)) {
    return null;
  }
  return input.providerType;
}

export interface ChatAccountRoute {
  readonly providerType: AgentProviderType | undefined;
  readonly model: string | undefined;
  readonly sessionAccountProxyRouted: boolean | undefined;
  readonly chatChoseAiCredits: boolean;
  readonly subscriptionBillingOverride?: boolean;
}

export function resolveChatAccountSource(
  input: ChatAccountRoute & {
    readonly status: AccountProxyStatus | null;
    readonly aiCreditsRoutingMode: AiCreditsRoutingMode | null;
  },
): ProviderAccountSource {
  const harness = accountProxyHarnessForChat(input);
  if (harness === null) return 'native';
  if (input.sessionAccountProxyRouted !== undefined) {
    return input.sessionAccountProxyRouted ? 'account-proxy' : 'native';
  }
  if (
    aiCreditsOutrankAccountProxy({
      chatChoseAiCredits: input.chatChoseAiCredits,
      routingMode: input.aiCreditsRoutingMode,
      subscriptionBillingOverride: input.subscriptionBillingOverride,
    })
  ) {
    return 'native';
  }
  return isProxyRoutingHarness(input.status, harness)
    ? 'account-proxy'
    : 'native';
}

export function aiCreditsOutrankAccountProxy(input: {
  readonly chatChoseAiCredits: boolean;
  readonly routingMode: AiCreditsRoutingMode | null;
  readonly subscriptionBillingOverride?: boolean;
}): boolean {
  if (input.chatChoseAiCredits) return true;
  return !input.subscriptionBillingOverride && input.routingMode === 'on';
}

const SIGNED_OUT_PATTERN =
  /unauthori[sz]ed|authentication|invalid.credentials|expired.token|\b401\b|\b403\b/i;

export function isAccountProxyAccountSignedOut(
  account: AccountProxyAccount,
): boolean {
  return (
    account.status === 'sign-in-required' ||
    (account.status === 'error' &&
      SIGNED_OUT_PATTERN.test(account.statusMessage ?? ''))
  );
}

const HARNESS_LABELS: Readonly<Record<AccountProxyHarness, string>> = {
  claude: 'Claude',
  codex: 'Codex',
};

export function accountProxyNoUsableAccountsMessage(
  accounts: readonly AccountProxyAccount[],
  harness: AccountProxyHarness,
): string | null {
  const providers = HARNESS_PROVIDERS[harness];
  const own = accounts.filter((account) => providers.has(account.provider));
  const label = HARNESS_LABELS[harness];
  if (own.length === 0) {
    return `The account proxy has no ${label} accounts. Add one in ${ACCOUNT_PROXY_SETTINGS_REFERENCE}, or turn off Use for ${label} there.`;
  }
  if (
    own.some(
      (account) =>
        account.status !== 'disabled' &&
        !isAccountProxyAccountSignedOut(account),
    )
  ) {
    return null;
  }
  if (own.every(isAccountProxyAccountSignedOut)) {
    return `The account proxy's ${label} accounts need a new login. Log in again in ${ACCOUNT_PROXY_SETTINGS_REFERENCE}, or turn off Use for ${label} there.`;
  }
  return `None of the account proxy's ${label} accounts can be used. Turn one on or log in again in ${ACCOUNT_PROXY_SETTINGS_REFERENCE}, or turn off Use for ${label} there.`;
}

export function isAccountProxyReadyForHarness(
  status: AccountProxyStatus | null,
  harness: AccountProxyHarness,
): boolean {
  if (!status?.available || status.state !== 'connected' || status.error) {
    return false;
  }
  if (!(harness === 'claude' ? status.routeClaude : status.routeCodex)) {
    return false;
  }
  return countReadyAccountProxyAccounts(status.accounts, harness) > 0;
}
