export const UNSTOPPABLE_DOMAINS_ENVIRONMENTS = [
  'production',
  'sandbox',
  'staging',
] as const;

export type UnstoppableDomainsEnvironment =
  (typeof UNSTOPPABLE_DOMAINS_ENVIRONMENTS)[number];

const WEB_BASE_URLS: Record<UnstoppableDomainsEnvironment, string> = {
  production: 'https://unstoppabledomains.com',
  sandbox: 'https://ud-sandbox.com',
  staging: 'https://domains.ud-staging.com',
};

const AI_CREDITS_PURCHASE_PATH = '/account/ai-credits?purchase=1';

const AI_CREDITS_ACCOUNT_PATH = '/account/ai-credits';

function coerceEnvironment(
  raw: string | undefined,
): UnstoppableDomainsEnvironment | null {
  const normalized = raw?.trim().toLowerCase();
  return (
    UNSTOPPABLE_DOMAINS_ENVIRONMENTS.find(
      (candidate) => candidate === normalized,
    ) ?? null
  );
}

function getBuildTimeEnvironment(): UnstoppableDomainsEnvironment | null {
  return typeof __CANOPY_UD_OAUTH_ENV__ === 'string'
    ? coerceEnvironment(__CANOPY_UD_OAUTH_ENV__)
    : null;
}

export function getUnstoppableDomainsEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): UnstoppableDomainsEnvironment {
  return (
    coerceEnvironment(env.CANOPY_UD_OAUTH_ENV) ??
    getBuildTimeEnvironment() ??
    'staging'
  );
}

export function getUnstoppableDomainsWebBaseUrl(): string {
  return WEB_BASE_URLS[getUnstoppableDomainsEnvironment()];
}

export function getUnstoppableDomainsAiCreditsPurchaseUrl(): string {
  return `${getUnstoppableDomainsWebBaseUrl()}${AI_CREDITS_PURCHASE_PATH}`;
}

export function getUnstoppableDomainsAiCreditsManageUrl(): string {
  return `${getUnstoppableDomainsWebBaseUrl()}${AI_CREDITS_ACCOUNT_PATH}`;
}
