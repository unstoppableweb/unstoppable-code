import { sanitizeCallbackURL } from '@/lib/callback-url';
import { readHostnameListSetting } from '@/lib/config/strict-list';
import type { WebSignInMode } from '@/lib/web-signin/ui-config';

function automaticSsoHosts(): readonly string[] {
  return readHostnameListSetting('CANOPY_WEB_SSO_ENTRY_HOSTS').values;
}

export function isAutomaticSsoEntry(input: {
  requestHost: string | null;
  mode: WebSignInMode;
}): boolean {
  if (input.mode !== 'oidc' || input.requestHost === null) return false;
  return automaticSsoHosts().includes(input.requestHost.trim().toLowerCase());
}

export function buildSsoFailureUrl(callbackURL: string): string {
  const params = new URLSearchParams({
    error: 'oauth',
    callbackURL: sanitizeCallbackURL(callbackURL),
  });
  return `/login?${params.toString()}`;
}
