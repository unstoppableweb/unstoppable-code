import { sanitizeCallbackURL } from '@/lib/callback-url';
import { readHostnameListSetting } from '@/lib/config/strict-list';
import type { WebSignInMode } from '@/lib/web-signin/ui-config';

/**
 * The hosts that enter automatic SSO (`CANOPY_WEB_SSO_ENTRY_HOSTS`, CAN-7958;
 * Helm sets each environment's). Exact hostnames only: a malformed entry is
 * dropped with a boot warning and never widens the match. Unset means no host
 * is an SSO-entry host.
 */
function automaticSsoHosts(): readonly string[] {
  return readHostnameListSetting('CANOPY_WEB_SSO_ENTRY_HOSTS').values;
}

/**
 * Whether this exact request authority should enter the automatic SSO flow.
 *
 * The caller must pass the raw validated request host, never a resolved origin
 * that may have fallen back to a canonical deployment host.
 */
export function isAutomaticSsoEntry(input: {
  requestHost: string | null;
  mode: WebSignInMode;
}): boolean {
  if (input.mode !== 'oidc' || input.requestHost === null) return false;
  return automaticSsoHosts().includes(input.requestHost.trim().toLowerCase());
}

/** Build the bounded failure destination for a new automatic SSO transaction. */
export function buildSsoFailureUrl(callbackURL: string): string {
  const params = new URLSearchParams({
    error: 'oauth',
    callbackURL: sanitizeCallbackURL(callbackURL),
  });
  return `/login?${params.toString()}`;
}
