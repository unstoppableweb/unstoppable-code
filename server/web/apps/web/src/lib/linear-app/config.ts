// ---------------------------------------------------------------------------
// The "Unstoppable" Linear OAuth app's config (CAN-10220). One app per
// deployment: production's is public and unlisted, owned by the Unstoppable
// Domains Linear workspace; dev and staging use a private app in the Linear
// test workspace. Each brings its own id and secret through configuration.
//
// - `LINEAR_APP_CLIENT_ID` (non-secret)
// - `LINEAR_APP_CLIENT_SECRET` (secret): the code exchange and token refresh.
//
// Either missing or malformed → the Linear flows are unavailable.
// ---------------------------------------------------------------------------

import 'server-only';
import { canonicalOriginFor } from '@/lib/oauth-server/issuer';

export interface LinearAppConfig {
  readonly clientId: string;
  readonly clientSecret: string;
}

type Env = NodeJS.ProcessEnv;

/**
 * Linear ids: client ids are hex, organization and user ids UUIDs. The
 * pattern also keeps `AAD_FIELD_SEPARATOR` out of the AAD fields; 64 is the
 * column width.
 */
const LINEAR_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

export function isLinearId(value: unknown): value is string {
  return typeof value === 'string' && LINEAR_ID_PATTERN.test(value);
}

/** The app's config, or null when either part is missing or malformed. */
export function readLinearAppConfig(
  env: Env = process.env,
): LinearAppConfig | null {
  const clientId = env.LINEAR_APP_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.LINEAR_APP_CLIENT_SECRET?.trim() ?? '';
  if (!isLinearId(clientId) || clientSecret === '') return null;
  return { clientId, clientSecret };
}

/** The brand whose web origin Linear's redirects return to. */
const LINEAR_APP_BRAND_ID = 'unstoppable-code';

/** The web origin the browser returns to, or null when none is known. */
export function linearAppWebOrigin(env: Env = process.env): string | null {
  const canonical = canonicalOriginFor(LINEAR_APP_BRAND_ID, env);
  if (canonical !== null) return canonical.replace(/\/+$/, '');
  const authUrl = env.BETTER_AUTH_URL?.trim();
  if (!authUrl) return null;
  try {
    return new URL(authUrl).origin;
  } catch {
    return null;
  }
}

export const LINEAR_INSTALL_CALLBACK_PATH = '/api/v1/linear/install/callback';

/** The install callback the app registers, on the web origin. */
export function linearInstallRedirectUri(
  env: Env = process.env,
): string | null {
  const origin = linearAppWebOrigin(env);
  return origin === null ? null : `${origin}${LINEAR_INSTALL_CALLBACK_PATH}`;
}
