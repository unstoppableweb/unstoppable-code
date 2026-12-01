import { CALLBACK_URL_PARAM, sanitizeCallbackURL } from '@/lib/callback-url';
import { prisma } from '@/lib/prisma';
import { oauthStateVerificationIdentifier } from '@/lib/oauth-state-identifier';
import { resolveTrustedOrigin } from '@/lib/request-origin';

const GENERIC_OAUTH_CALLBACK_PREFIX = '/api/auth/oauth2/callback/';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recover the validated web failure destination stored in Better Auth's OAuth
 * verification row. Generic OAuth checks provider errors before parsing this
 * state itself, so the catch-all route needs this narrow read-only recovery.
 */
export async function resolveWebProviderErrorCallback(
  requestUrl: URL,
): Promise<string | null> {
  if (!requestUrl.pathname.startsWith(GENERIC_OAUTH_CALLBACK_PREFIX)) {
    return null;
  }

  const state = requestUrl.searchParams.get('state');
  if (!state) return null;

  try {
    const verification = await prisma.verification.findFirst({
      where: {
        identifier: oauthStateVerificationIdentifier(state),
        expiresAt: { gt: new Date() },
      },
      select: { value: true },
    });
    if (!verification) return null;

    const stored: unknown = JSON.parse(verification.value);
    if (
      !isRecord(stored) ||
      stored.oauthState !== state ||
      typeof stored.expiresAt !== 'number' ||
      stored.expiresAt <= Date.now() ||
      typeof stored.errorURL !== 'string'
    ) {
      return null;
    }

    const errorCallback = new URL(stored.errorURL, requestUrl.origin);
    const callbackURL = errorCallback.searchParams.get(CALLBACK_URL_PARAM);
    if (
      resolveTrustedOrigin(errorCallback.origin) !== errorCallback.origin ||
      errorCallback.pathname !== '/login' ||
      errorCallback.searchParams.get('error') !== 'oauth' ||
      (callbackURL !== null &&
        sanitizeCallbackURL(callbackURL) !== callbackURL) ||
      Array.from(errorCallback.searchParams.keys()).some(
        (key) => key !== 'error' && key !== CALLBACK_URL_PARAM,
      ) ||
      Boolean(errorCallback.hash)
    ) {
      return null;
    }

    return errorCallback.origin === requestUrl.origin
      ? `${errorCallback.pathname}${errorCallback.search}`
      : errorCallback.toString();
  } catch {
    return null;
  }
}
