import { auth } from '@/lib/auth';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { consumeGuestAuthRateLimit } from '@/lib/desktop-auth/guest-rate-limit';
import { isBrowserGuestsEnabledForAnonymous } from '@/lib/feature-flags/browser-guests';
import { GUEST_DEVICE_ID_HEADER } from '@/lib/guest-device-id';
import { withUniqueConstraintRetry } from '@/lib/guest-auth-service';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const logger = loggerFor('browser-guest-mint');

/** Better Auth `anonymous` plugin sign-in endpoint, as mounted by the catch-all. */
export const BROWSER_GUEST_MINT_PATH = '/api/auth/sign-in/anonymous';

export { GUEST_DEVICE_ID_HEADER };

/** Matches `GuestDevice.clientDeviceId @db.VarChar(256)`. */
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

/**
 * Strict, never-truncating validation, matching `mintGuestSession`: silently
 * slicing an overlong id could map two distinct ids onto the same first 256
 * chars and re-point the wrong device's `GuestDevice` row.
 */
export function normalizeClientDeviceId(raw: string | null): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.length > MAX_CLIENT_DEVICE_ID_LENGTH) {
    return null;
  }
  return trimmed;
}

/**
 * Bot-challenge seam (REG-2784). Deliberately a no-op today: this is the single
 * slot a Turnstile-style verifier plugs into, so adding one later is one
 * function body rather than a change to the mint flow, the route, or the order
 * of the gates around it. Returning `true` means "not proven to be a bot",
 * which is exactly today's behavior with no vendor wired up.
 */
export async function verifyGuestMintChallenge(
  _request: Request,
): Promise<boolean> {
  return true;
}

/**
 * The composed pre-mint gate for browser guests, in order:
 *
 *  1. `canopy-web-browser-guests`. Off (including "LaunchDarkly unreachable"
 *     and "no SDK key") means the endpoint does not exist — 404, matching the
 *     shape `rejectDisabledEmailPasswordAuthPost` already uses for a
 *     flag-disabled Better Auth path rather than advertising a gated feature.
 *     Closed sign-up (CAN-7959) then answers 403 before the user create hook
 *     would refuse the guest.
 *  2. An existing real session. Better Auth's anonymous endpoint happily mints
 *     a guest for a signed-in user and REPLACES their session cookie with it,
 *     which would silently sign a real account out into a throwaway one. (An
 *     existing GUEST session is already refused by the plugin itself.)
 *  3. Device-id validation. Rejected before the limiter on purpose: a malformed
 *     request does zero database work and allocates no bucket, so it is not a
 *     mint-abuse vector (raw request volume is bounded at Kong/Fastly), while
 *     admitting an unbounded header value would make it a rate-limiter map key.
 *  4. The existing two-bucket limiter (IP-only backstop, then IP+device) shared
 *     with the desktop guest mint. Reused, not forked — the desktop mint and
 *     this one create the same kind of row and belong in the same budget.
 *  5. The bot-challenge seam above.
 */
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

  // Costs nothing for the common case: with no session cookie
  // `getSession` short-circuits before touching the database.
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

/**
 * Better Auth types `user.id` as a string, but Canopy runs
 * `advanced.database.generateId: 'serial'`, so the value on the wire is the
 * Postgres serial. Both shapes are accepted rather than trusting either.
 */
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

/**
 * Bind the device id to the freshly minted guest, with the same re-point
 * semantics the desktop mint uses: `GuestDevice.clientDeviceId` is `@unique`,
 * so a device whose previous guest was merged away (the merge deletes the row)
 * or retired simply gets a new row, and one that still points at a stale guest
 * is re-pointed. The `P2002` retry covers two first mints for the same brand-new
 * device id racing on the create leg; the retry then takes the update leg.
 *
 * **Fail-open.** The binding is a rate-limiting and bookkeeping aid, not the
 * identity — the session cookie already set on this response is. Turning a
 * successful mint into an error because a secondary write failed would strand a
 * visitor who is, as far as the browser is concerned, already signed in.
 *
 * Takes the mint response as-is and clones it internally, on the success path
 * only: the caller still has to return that response, and reading its body
 * would consume the stream out from under it.
 */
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
