const FIRST_PARTY_GOOGLE_OAUTH_RESOURCE_ORIGINS: ReadonlySet<string> = new Set([
  'https://code.unstoppabledomains.com',
  'https://code.ud-staging.com',
  'https://app.unstoppable.ai',
]);
const GOOGLE_TOKEN_ORIGIN = 'https://oauth2.googleapis.com';

function firstNonEmptyString(
  ...values: Array<string | undefined>
): string | undefined {
  return values.find((value) => value !== undefined && value.trim().length > 0);
}

export function resolveMcpGoogleOAuthClientSecret(
  configuredSecret: string | undefined,
  resourceUrl: string | undefined,
  tokenUrl: string | undefined,
  bundledSecret: () => string | undefined,
): string | undefined {
  const configured = firstNonEmptyString(configuredSecret);
  if (configured) return configured;
  if (!resourceUrl || !tokenUrl) return undefined;
  let resourceOrigin: string;
  let tokenOrigin: string;
  try {
    resourceOrigin = new URL(resourceUrl).origin;
    tokenOrigin = new URL(tokenUrl).origin;
  } catch {
    return undefined;
  }
  if (!FIRST_PARTY_GOOGLE_OAUTH_RESOURCE_ORIGINS.has(resourceOrigin))
    return undefined;
  if (tokenOrigin !== GOOGLE_TOKEN_ORIGIN) return undefined;
  return bundledSecret();
}
