import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { chatOrganizationHandoffPath } from '@/lib/chat-organization-handoff';
import { isInviteLinksEnabledForBrowserUser } from '@/lib/feature-flags/invites';
import {
  InviteServiceError,
  type InviteRedeemOutcome,
  redeemInvite,
  resolveRedeemableInviteOrgExternalId,
} from '@/lib/invite-service';
import { publicRoute } from '@/lib/observability/api-route';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { getCurrentSessionUserAllowPending } from '@/lib/session-user';

// Emits a relative `Location` so the browser resolves it against its own
// address bar (the true public origin). This avoids building absolute URLs
// from `request.url`, whose authority is the internal bind host
// (0.0.0.0:3000) in the packaged standalone server.
//
// Each Set-Cookie value is appended as its own header: a comma-joined single
// line (what `Headers.get('set-cookie')` returns) makes the browser keep only
// one cookie, for example only one scope of a session that lives at both the
// brand host and the parent cookie domain.
function redirectRelative(
  location: string,
  setCookies: readonly string[] = [],
): NextResponse {
  const response = new NextResponse(null, {
    status: 307,
    headers: { location },
  });
  for (const setCookie of setCookies) {
    response.headers.append('set-cookie', setCookie);
  }
  return response;
}

/**
 * Whether the browser says this request may redeem: a top-level document
 * navigation (a link, or an OAuth or email callback), the app's own
 * client-side navigation (the lander's `<Link>` fetch, `same-origin`
 * `cors`/`empty`), or a client that sends no fetch metadata. An image, a
 * frame's navigation or a fetch from anywhere else may not: a browser can
 * attach the session cookie to one (Chromium after a cross-site redirect,
 * WebKit from a shared artifact's frame, any browser for a same-origin
 * image), and its `Sec-Fetch-*` headers say what it is.
 */
function mayRedeem(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  const mode = request.headers.get('sec-fetch-mode');
  const dest = request.headers.get('sec-fetch-dest');
  if (site === null && mode === null && dest === null) return true;
  if (mode === 'navigate' && dest === 'document') return true;
  return site === 'same-origin' && mode === 'cors' && dest === 'empty';
}

// This is a GET route handler on purpose: the post-OAuth callback arrives as
// a plain GET navigation, route handlers (unlike RSC pages) can set cookies,
// and the proxy already bounces cookie-less visitors to /login with the
// callbackURL preserved. A forged GET isn't benign: for an ACTIVE user it
// joins the inviting organization. So only the requests `mayRedeem` admits
// redeem; anything else goes to the lander. A cross-site top-level
// navigation still redeems, because callbacks arrive that way, so a page
// elsewhere can still send a signed-in user here with one click. CAN-8421
// tracks closing that with a confirmation step for ACTIVE users.
export const GET = publicRoute(
  'invite/[code]/accept',
  async (
    request: Request,
    { params }: { params: Promise<{ code: string }> },
  ): Promise<Response> => {
    const { code } = await params;
    const landerPath = `/invite/${encodeURIComponent(code)}`;

    if (!mayRedeem(request)) return redirectRelative(landerPath);

    const authResult = await getCurrentSessionUserAllowPending(request);

    if (!authResult.ok) {
      // Defense in depth — the proxy normally redirects cookie-less requests.
      return redirectRelative('/login');
    }

    const { user } = authResult;
    const enabled = await isInviteLinksEnabledForBrowserUser(user);

    if (!enabled) {
      return redirectRelative(landerPath);
    }

    // Joining no longer depends on a paid plan, so there is no billing gate
    // here. Resolve the organization the invitation joins, which `/chat`
    // preselects in the workspace switcher after the redirect.
    const landingOrgExternalId =
      (await resolveRedeemableInviteOrgExternalId(code, user)) ??
      (await resolveRedeemableInviteOrgExternalId(code));

    let outcome: InviteRedeemOutcome;

    try {
      outcome = await redeemInvite({
        code,
        user,
        redeemedByIp: resolveTrustedClientIp(request),
      });
    } catch (error) {
      if (error instanceof InviteServiceError) {
        return redirectRelative(landerPath);
      }

      throw error;
    }

    switch (outcome) {
      case 'redeemed': {
        const acceptedDestination =
          chatOrganizationHandoffPath(landingOrgExternalId);
        // The session cookie cache still says PENDING for up to 5 minutes,
        // which would bounce `/chat` straight back to `/pending`. Re-fetch the
        // session with the cookie cache disabled and forward the refreshed
        // Set-Cookie on the redirect.
        const refreshed = await auth.api.getSession({
          headers: request.headers,
          query: { disableCookieCache: true },
          returnHeaders: true,
        });
        return redirectRelative(
          acceptedDestination,
          refreshed.headers.getSetCookie(),
        );
      }
      case 'already-active': {
        const acceptedDestination =
          chatOrganizationHandoffPath(landingOrgExternalId);
        return redirectRelative(acceptedDestination);
      }
      case 'not-eligible':
        return redirectRelative('/login');
      case 'wrong-email':
        // The invite was bound to a different (or unverified) email. Surface a
        // clear reason on the lander rather than a generic invalid state.
        return redirectRelative(`${landerPath}?error=wrong-email`);
      case 'invalid':
        return redirectRelative(landerPath);
    }
  },
);
