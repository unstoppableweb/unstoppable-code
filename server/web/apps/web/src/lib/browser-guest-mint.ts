import { auth } from '@/lib/auth';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { consumeGuestAuthRateLimit } from '@/lib/desktop-auth/guest-rate-limit';
import { isBrowserGuestsEnabledForAnonymous } from '@/lib/feature-flags/browser-guests';
import { GUEST_DEVICE_ID_HEADER } from '@/lib/guest-device-id';
import { withUniqueConstraintRetry } from '@/lib/guest-auth-service';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const logger = loggerFor('browser-guest-mint');

export const BROWSER_GUEST_MINT_PATH = '/api/auth/sign-in/anonymous';

export { GUEST_DEVICE_ID_HEADER };

const MAX_CLIENT_DEVICE_ID_LENGTH = 256;

export type BrowserGuestMintGateResult =
  | { ok: false; response: Response }
  | { ok: true; clientDeviceId: string };

export function isBrowserGuestMintRequest(request: Request): boolean {
  return (
    request.method === 'POST' &&
    new URL(request.url).pathname === BROWSER_GUEST_MINT_PATH
  );
}

export function normalizeClientDeviceId(raw: string | null): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.length > MAX_CLIENT_DEVICE_ID_LENGTH) {
    return null;
  }
  return trimmed;
}

export async function verifyGuestMintChallenge(
  _request: Request,
): Promise<boolean> {
  return true;
}

export async function guardBrowserGuestMint(
  request: Request,
): Promise<BrowserGuestMintGateResult> {
  if (!(await isBrowserGuestsEnabledForAnonymous())) {
    return {
      ok: false,
      response: Response.json({ error: 'Not found' }, { status: 404 }),
    };
  }
  if (isSignUpClosed()) {
    return {
      ok: false,
      response: Response.json({ error: 'Sign-up is closed' }, { status: 403 }),
    };
  }

  const existingSession = await auth.api.getSession({
    headers: request.headers,
  });
  if (existingSession && existingSession.user.isAnonymous !== true) {
    return {
      ok: false,
      response: Response.json({ error: 'Already signed in' }, { status: 400 }),
    };
  }

  const clientDeviceId = normalizeClientDeviceId(
    request.headers.get(GUEST_DEVICE_ID_HEADER),
  );
  if (!clientDeviceId) {
    return {
      ok: false,
      response: Response.json(
        { error: 'A valid device id header is required' },
        { status: 400 },
      ),
    };
  }

  const rateLimit = consumeGuestAuthRateLimit(request, clientDeviceId);
  if (rateLimit.limited) {
    return {
      ok: false,
      response: Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
        },
      ),
    };
  }

  if (!(await verifyGuestMintChallenge(request))) {
    return {
      ok: false,
      response: Response.json(
        { error: 'Challenge verification failed' },
        { status: 403 },
      ),
    };
  }

  return { ok: true, clientDeviceId };
}

function readMintedUserId(body: unknown): number | null {
  if (typeof body !== 'object' || body === null || !('user' in body)) {
    return null;
  }
  const user = body.user;
  if (typeof user !== 'object' || user === null || !('id' in user)) {
    return null;
  }
  const rawId = user.id;
  if (typeof rawId !== 'number' && typeof rawId !== 'string') {
    return null;
  }
  const parsed = Number(rawId);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function bindBrowserGuestDevice(
  response: Response,
  clientDeviceId: string,
): Promise<void> {
  if (!response.ok) {
    return;
  }

  try {
    const userId = readMintedUserId(await response.clone().json());
    if (userId === null) {
      logger.error('Browser guest mint returned no usable user id', {
        clientDeviceId,
      });
      return;
    }

    await withUniqueConstraintRetry(() =>
      prisma.guestDevice.upsert({
        where: { clientDeviceId },
        update: { userId },
        create: { clientDeviceId, userId },
      }),
    );
  } catch (error) {
    logger.error('Failed to bind guest device after browser mint', {
      error,
      clientDeviceId,
    });
  }
}
