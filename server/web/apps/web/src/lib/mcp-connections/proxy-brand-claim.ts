import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSigningSecrets } from '@/lib/two-factor-session';

/**
 * The brand whose catalog a cloud chat's MCP call is checked against
 * (REG-3042). A chat's bundle reaches the proxy through the shared broker
 * host, which names its own brand rather than the one that built the bundle,
 * so the producer signs the bundle's brand into each proxied server's headers
 * and the proxy trusts only that. The claim is bound to the route it was
 * signed for and carries no credential: the session token still authorizes
 * the call.
 */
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

/**
 * `brand.signature` for `routeId`. Throws without a signing secret: an
 * unsigned server is one the proxy refuses for every curated call, so a
 * bundle is never built that way. Deployed environments always configure the
 * secret (Better Auth refuses to start in production without it); a local
 * server needs `BETTER_AUTH_SECRET` set to bundle account MCP servers.
 */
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

/** The brand `claim` was signed with for `routeId`, or null for any other value. */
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
