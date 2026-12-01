import type { OAuth2Tokens } from '@better-auth/core/oauth2';
import type { GenericOAuthUserInfo } from 'better-auth/plugins';
import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { resolveOAuthLinkEmail } from '../auth/email-identity';
import { normalizeEmailAddress } from '../email-validation';
import { prisma } from '../prisma';
import { loadOidcMetadata } from './oidc-discovery';
import { assertStrictSignInEmail } from './strict-email';
import { verifiedOidcSubject } from './oidc-token';

const USERINFO_TIMEOUT_MS = 5_000;

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

/** Which UserInfo check rejected the sign-in; logged instead of any value. */
type OidcUserInfoCheck =
  | 'access_token_missing'
  | 'userinfo_url_mismatch'
  | 'userinfo_status'
  | 'userinfo_body'
  | 'subject'
  | 'email_unverified'
  | 'email'
  | 'userinfo_failed';

const log = loggerFor('web-signin/oidc');

function rejectUserInfo(
  check: OidcUserInfoCheck,
  meta: Record<string, unknown> = {},
): null {
  log.warn('web_signin.oidc_userinfo_rejected', { check, ...meta });
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Map strict UserInfo claims onto Better Auth's generic-OAuth identity shape. */
export async function resolveOidcSignInUserInfo(
  tokens: OAuth2Tokens,
  expectedSubject: string | null = verifiedOidcSubject(tokens),
): Promise<GenericOAuthUserInfo | null> {
  try {
    const accessToken = tokens.accessToken;
    if (typeof accessToken !== 'string' || accessToken.trim() === '')
      return rejectUserInfo('access_token_missing');

    const issuer = requiredEnv('CANOPY_WEB_OIDC_ISSUER');
    const discoveryUrl = requiredEnv('CANOPY_WEB_OIDC_DISCOVERY_URL');
    const pinnedUserInfoUrl = requiredEnv('CANOPY_WEB_OIDC_USERINFO_URL');
    const metadata = await loadOidcMetadata({ issuer, discoveryUrl });
    if (metadata.userInfoUrl !== pinnedUserInfoUrl)
      return rejectUserInfo('userinfo_url_mismatch');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), USERINFO_TIMEOUT_MS);
    timeout.unref?.();
    let body: unknown;
    try {
      const response = await fetch(pinnedUserInfoUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (!response.ok)
        return rejectUserInfo('userinfo_status', { status: response.status });
      body = await response.json();
    } finally {
      clearTimeout(timeout);
    }
    if (!isRecord(body)) return rejectUserInfo('userinfo_body');

    const subject = typeof body.sub === 'string' ? body.sub : '';
    if (
      expectedSubject === null ||
      subject !== expectedSubject ||
      subject.trim() === '' ||
      subject !== subject.trim()
    )
      return rejectUserInfo('subject');
    if (body.email_verified !== true) return rejectUserInfo('email_unverified');
    if (typeof body.email !== 'string') return rejectUserInfo('email');
    const normalizedEmail = normalizeEmailAddress(body.email);
    if (!normalizedEmail) return rejectUserInfo('email');
    assertStrictSignInEmail(normalizedEmail);
    // The strict check gates the provider value; the stored address it may
    // resolve to is not re-asserted.
    const email = await resolveOAuthLinkEmail(prisma, normalizedEmail);

    const providerName =
      typeof body.name === 'string' && body.name.trim() !== ''
        ? body.name
        : normalizedEmail;
    const image =
      typeof body.picture === 'string' && body.picture.trim() !== ''
        ? body.picture
        : undefined;

    return {
      id: `${encodeURIComponent(metadata.issuer)}#${encodeURIComponent(subject)}`,
      email,
      emailVerified: true,
      name: providerName,
      image,
    };
  } catch (error) {
    // Returning null is Better Auth's supported sanitized failure path. Never
    // log a provider response, access token, or discovery document here; the
    // error's message-free fields name the failure.
    return rejectUserInfo('userinfo_failed', safeErrorMeta(error));
  }
}
