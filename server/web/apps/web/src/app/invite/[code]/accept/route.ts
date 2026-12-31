import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { chatOrganizationHandoffPath } from '@/lib/chat-organization-handoff';
import {
  InviteServiceError,
  type InviteRedeemOutcome,
  redeemInvite,
  resolveRedeemableInviteOrgExternalId,
} from '@/lib/invite-service';
import { publicRoute } from '@/lib/observability/api-route';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { getCurrentSessionUserAllowPending } from '@/lib/session-user';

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

function mayRedeem(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  const mode = request.headers.get('sec-fetch-mode');
  const dest = request.headers.get('sec-fetch-dest');
  if (site === null && mode === null && dest === null) return true;
  if (mode === 'navigate' && dest === 'document') return true;
  return site === 'same-origin' && mode === 'cors' && dest === 'empty';
}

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
      return redirectRelative('/login');
    }

    const { user } = authResult;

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
        return redirectRelative(`${landerPath}?error=wrong-email`);
      case 'invalid':
        return redirectRelative(landerPath);
    }
  },
);
