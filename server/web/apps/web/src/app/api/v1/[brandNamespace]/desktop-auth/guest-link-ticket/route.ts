import { v1Route } from '@/lib/observability/api-route';
import { jsonError } from '@/app/api/v1/[brandNamespace]/desktop-auth/_lib';
import { requireBrandForRoute } from '@/lib/brand';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { consumeGuestAuthRateLimit } from '@/lib/desktop-auth/guest-rate-limit';
import { mintGuestLinkTicket } from '@/lib/guest-auth-service';

/**
 * Mint a single-use guest-link ticket for the guest identified by the guest
 * `csk_` bearer. The ticket rides the OAuth authorize flow so a later sign-in
 * merges the guest's data into the real user. Only guest-minted keys may call
 * this — a real key gets a 403.
 */
export const POST = v1Route(
  '[brandNamespace]/desktop-auth/guest-link-ticket',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return jsonError(auth.status, auth.error);
    }
    if (auth.user.apiKeySource !== 'GUEST') {
      return jsonError(403, 'Only guest sessions can request a link ticket');
    }

    // Key the per-device bucket by the authenticated guest user id (this route is
    // guest-authenticated) rather than `null`, so guests behind one NAT egress IP
    // don't share a single `device:unknown` bucket and throttle each other.
    const rateLimit = consumeGuestAuthRateLimit(
      request,
      `guest:${auth.user.id}`,
    );
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
        },
      );
    }

    return Response.json(
      await mintGuestLinkTicket({ guestUserId: auth.user.id }),
    );
  },
);
