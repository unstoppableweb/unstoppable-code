import 'server-only';
import { canonicalOriginFor } from '@/lib/oauth-server/issuer';

export interface LinearAppConfig {
  readonly clientId: string;
  readonly clientSecret: string;
}

type Env = NodeJS.ProcessEnv;

const LINEAR_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

export function isLinearId(value: unknown): value is string {
  return typeof value === 'string' && LINEAR_ID_PATTERN.test(value);
}

export function readLinearAppConfig(
  env: Env = process.env,
): LinearAppConfig | null {
  const clientId = env.LINEAR_APP_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.LINEAR_APP_CLIENT_SECRET?.trim() ?? '';
  if (!isLinearId(clientId) || clientSecret === '') return null;
  return { clientId, clientSecret };
}

const LINEAR_APP_BRAND_ID = 'unstoppable-code';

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

export function linearInstallRedirectUri(
  env: Env = process.env,
): string | null {
  const origin = linearAppWebOrigin(env);
  return origin === null ? null : `${origin}${LINEAR_INSTALL_CALLBACK_PATH}`;
}
