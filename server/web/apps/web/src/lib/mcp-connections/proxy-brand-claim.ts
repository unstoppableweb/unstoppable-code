import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSigningSecrets } from '@/lib/two-factor-session';

export const MCP_PROXY_BRAND_CLAIM_HEADER = 'x-canopy-mcp-brand';

const CLAIM_DOMAIN = 'canopy-mcp-proxy-brand:v1';

function signature(secret: string, routeId: string, brand: string): string {
  return createHmac('sha256', secret)
    .update(`${CLAIM_DOMAIN}\n${routeId}\n${brand}`, 'utf8')
    .digest('base64url');
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function mcpProxyBrandClaim(
  routeId: string,
  brandExternalId: string,
): string {
  const [secret] = getSigningSecrets();
  if (secret === undefined)
    throw new Error(
      'BETTER_AUTH_SECRET or BETTER_AUTH_SECRETS must be configured to sign MCP proxy brand claims',
    );
  return `${brandExternalId}.${signature(secret, routeId, brandExternalId)}`;
}

export function verifyMcpProxyBrandClaim(
  routeId: string,
  claim: string | null,
): string | null {
  if (claim === null) return null;
  const separator = claim.lastIndexOf('.');
  if (separator <= 0) return null;
  const brand = claim.slice(0, separator);
  const signed = claim.slice(separator + 1);
  return getSigningSecrets().some((secret) =>
    sameText(signed, signature(secret, routeId, brand)),
  )
    ? brand
    : null;
}
