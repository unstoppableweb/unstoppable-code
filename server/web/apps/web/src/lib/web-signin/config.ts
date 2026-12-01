import type { GenericOAuthConfig } from 'better-auth/plugins';
import { legacyWebSignInProviders } from '@/hosted/registry.auth';
import { SSO_SERVER_PROVIDER_ID } from '../account-api-contracts';
import { resolveOidcSignInUserInfo } from './oidc-userinfo';
import { createOidcTokenExchange } from './oidc-token';
import {
  buildWebSignInUiConfig,
  INERT_WEB_SIGN_IN_UI_CONFIG,
  inertWebSignInUiConfig,
  isWebSignInMode,
  type SafeWebSignInUiConfig,
  type WebSignInMode,
} from './ui-config';

export const OIDC_SCOPES = ['openid', 'profile', 'email'] as const;

/** Generic OAuth config plus the RFC 9207 issuer every OIDC callback names. */
export interface WebSignInProviderConfig extends GenericOAuthConfig {
  issuer?: string;
}
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function resolveMode(): WebSignInMode {
  const raw = process.env.CANOPY_WEB_SIGN_IN_MODE?.trim() || 'legacy-ud';
  if (!isWebSignInMode(raw)) {
    throw new Error(`Invalid CANOPY_WEB_SIGN_IN_MODE: ${raw}`);
  }
  return raw;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required in OIDC mode`);
  return value;
}

function parseOidcUrl(
  name: string,
  options: { issuer?: boolean } = {},
): string {
  const value = requiredEnv(name);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`${name} must use HTTP or HTTPS`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${name} must not contain credentials`);
  }
  if (parsed.hash) throw new Error(`${name} must not contain a fragment`);
  if (options.issuer && parsed.search) {
    throw new Error(`${name} must not contain a query`);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (parsed.protocol !== 'https:' && !LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(`${name} must use HTTPS outside loopback development`);
  }
  return value;
}

function resolveOidcProvider(): WebSignInProviderConfig {
  const issuer = parseOidcUrl('CANOPY_WEB_OIDC_ISSUER', { issuer: true });
  // Discovery remains a runtime drift check, but Better Auth receives only the
  // endpoints that the bootstrap already validated and pinned.
  parseOidcUrl('CANOPY_WEB_OIDC_DISCOVERY_URL');
  const authorizationUrl = parseOidcUrl('CANOPY_WEB_OIDC_AUTHORIZATION_URL');
  const tokenUrl = parseOidcUrl('CANOPY_WEB_OIDC_TOKEN_URL');
  const userInfoUrl = parseOidcUrl('CANOPY_WEB_OIDC_USERINFO_URL');
  const jwksUrl = parseOidcUrl('CANOPY_WEB_OIDC_JWKS_URL');
  const clientId = requiredEnv('CANOPY_WEB_OIDC_CLIENT_ID');
  const clientSecret = requiredEnv('CANOPY_WEB_OIDC_CLIENT_SECRET');
  return {
    providerId: SSO_SERVER_PROVIDER_ID,
    clientId,
    clientSecret,
    authorizationUrl,
    tokenUrl,
    userInfoUrl,
    scopes: [...OIDC_SCOPES],
    responseType: 'code',
    pkce: true,
    authentication: 'basic',
    issuer,
    getToken: createOidcTokenExchange({
      clientId,
      clientSecret,
      tokenUrl,
      issuer,
      jwksUrl,
    }),
    getUserInfo: resolveOidcSignInUserInfo,
  };
}

function resolveLegacyProvider(): GenericOAuthConfig[] {
  return legacyWebSignInProviders();
}

function resolveProvidersForMode(
  mode: WebSignInMode,
): WebSignInProviderConfig[] {
  return mode === 'legacy-ud'
    ? resolveLegacyProvider()
    : [resolveOidcProvider()];
}

/** Build the mutually exclusive generic-OAuth config and fail closed. */
export function resolveWebSignInProviderConfig(): WebSignInProviderConfig[] {
  try {
    return resolveProvidersForMode(resolveMode());
  } catch {
    return [];
  }
}

/** Resolve the only browser-safe sign-in payload. This function is total. */
export function resolveWebSignInUiConfig(): SafeWebSignInUiConfig {
  let mode: WebSignInMode;
  try {
    mode = resolveMode();
  } catch {
    return INERT_WEB_SIGN_IN_UI_CONFIG;
  }
  try {
    const providers = resolveProvidersForMode(mode);
    return buildWebSignInUiConfig(mode, providers.length > 0);
  } catch {
    return inertWebSignInUiConfig(mode);
  }
}
