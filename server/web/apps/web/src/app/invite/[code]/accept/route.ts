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

// This is a GET route handler on purpose: the post-OAuth callback arrives as
// a plain GET navigation, route handlers (unlike RSC pages) can set cookies,
// and the proxy already bounces cookie-less visitors to /login with the
// callbackURL preserved. CSRF is benign here — the only effect of a forged
// GET is redeeming an invite for the victim's *own* PENDING account using a
// code the attacker already possesses.
export const GET = publicRoute(
  'invite/[code]/accept',
  async (
    request: Request,
    { params }: { params: Promise<{ code: string }> },
  ): Promise<Response> => {
    const { code } = await params;
    const landerPath = `/invite/${encodeURIComponent(code)}`;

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
