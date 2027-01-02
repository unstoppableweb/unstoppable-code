import type { TelemetryProvider } from './index';

export type SubscriptionProvider = Extract<
  TelemetryProvider,
  'claude' | 'codex'
>;

export function normalizePlanKey(
  provider: SubscriptionProvider,
  rawPlanType: string | null | undefined,
): string {
  const raw = (rawPlanType ?? '').trim().toLowerCase();
  const slug = raw.replace(/[\s_]+/g, '-');
  const known = KNOWN_PLAN_ALIASES[provider][slug];
  if (known) {
    return known;
  }
  const tierMatch = matchClaudeMaxTier(provider, slug);
  if (tierMatch) {
    return tierMatch;
  }
  const fallbackSlug = slug.length > 0 ? slug : 'unknown';
  return `${provider}:${fallbackSlug}`;
}

function matchClaudeMaxTier(
  provider: SubscriptionProvider,
  slug: string,
): string | null {
  if (provider !== 'claude' || !slug.includes('max')) {
    return null;
  }
  if (/(?:^|\D)20x?(?:\D|$)/.test(slug)) {
    return 'claude:max-20x';
  }
  if (/(?:^|\D)5x?(?:\D|$)/.test(slug)) {
    return 'claude:max-5x';
  }
  return null;
}

const KNOWN_PLAN_ALIASES: Record<
  SubscriptionProvider,
  Record<string, string>
> = {
  claude: {
    pro: 'claude:pro',
    max: 'claude:max-5x',
    'max-5x': 'claude:max-5x',
    max5x: 'claude:max-5x',
    'max-5': 'claude:max-5x',
    'max-20x': 'claude:max-20x',
    max20x: 'claude:max-20x',
    'max-20': 'claude:max-20x',
    team: 'claude:team',
    'team-premium': 'claude:team-premium',
    enterprise: 'claude:enterprise',
  },
  codex: {
    plus: 'codex:plus',
    pro: 'codex:pro',
    team: 'codex:business',
    business: 'codex:business',
    enterprise: 'codex:enterprise',
  },
};

export const DEFAULT_PLAN_PRICES_USD_PER_MONTH: Record<string, number | null> =
  {
    'claude:pro': 20,
    'claude:max-5x': 100,
    'claude:max-20x': 200,
    'claude:team': 30,
    'claude:team-premium': 150,
    'claude:enterprise': null,
    'codex:plus': 20,
    'codex:pro': 200,
    'codex:business': 25,
    'codex:enterprise': null,
  };

const PLAN_LABELS: Record<string, string> = {
  'claude:pro': 'Claude Pro',
  'claude:max-5x': 'Claude Max 5x',
  'claude:max-20x': 'Claude Max 20x',
  'claude:team': 'Claude Team',
  'claude:team-premium': 'Claude Team Premium',
  'claude:enterprise': 'Claude Enterprise',
  'codex:plus': 'ChatGPT Plus',
  'codex:pro': 'ChatGPT Pro',
  'codex:business': 'ChatGPT Business',
  'codex:enterprise': 'ChatGPT Enterprise',
};

export function providerForPlanKey(
  planKey: string,
): SubscriptionProvider | null {
  const [provider, ...rest] = planKey.split(':');
  const slug = rest.join(':');
  if (slug.length === 0) {
    return null;
  }
  return provider === 'claude' || provider === 'codex' ? provider : null;
}

export function labelForPlanKey(planKey: string): string {
  const known = PLAN_LABELS[planKey];
  if (known) {
    return known;
  }
  const [provider, ...rest] = planKey.split(':');
  const slug = rest.join(':');
  const providerLabel = provider === 'codex' ? 'ChatGPT' : titleCase(provider);
  const planLabel = titleCase(slug.replace(/-/g, ' '));
  return planLabel ? `${providerLabel} ${planLabel}` : providerLabel;
}

export function subscriptionLabelForPlanType(
  provider: SubscriptionProvider,
  rawPlanType: string | null | undefined,
): string | null {
  const planKey = normalizePlanKey(provider, rawPlanType);
  if (planKey === `${provider}:unknown`) {
    return null;
  }
  return labelForPlanKey(planKey);
}

function titleCase(value: string): string {
  return value
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function getEffectiveMonthlyPrice(
  planKey: string,
  overrides: ReadonlyMap<string, number>,
): number | null {
  const override = overrides.get(planKey);
  if (override !== undefined) {
    return override;
  }
  const fallback = DEFAULT_PLAN_PRICES_USD_PER_MONTH[planKey];
  return fallback ?? null;
}
