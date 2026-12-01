// App-level fixed Setup-URL callback for the "Unstoppable Code" GitHub App
// (CAN-405). GitHub redirects the admin here after an org install with
// `installation_id`, `setup_action`, and the signed `state` we issued. We
// verify, persist the connection, and bounce back to the org settings page.
//
// The same fixed URL also completes the personal "GitHub for cloud" install
// (REG-3020). That branch runs first and takes only a VERIFIED personal state
// (`lib/github/cloud-setup-route.ts`); every other request continues through
// the organization branch below exactly as before.

import { handleGitHubCloudSetup } from '@/lib/github/cloud-setup-route';
import { integrationsRoute } from '@/lib/observability/api-route';
import {
  buildExpiredGitHubConnectCookie,
  completeGitHubConnect,
  GITHUB_CONNECT_STATE_COOKIE,
  resolveGitHubConnectRedirectOrigin,
} from '@/lib/teams/github-connection-service';
import { getCurrentSessionUser } from '@/lib/session-user';
import { getRequestOrigin } from '@/lib/request-origin';
import { scheduleOrganizationProjectSeedingAfterGitHubConnect } from '@/lib/tracked-workspaces/github-connect-seeding';

function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie');
  if (!header) {
    return undefined;
  }
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    if (trimmed.slice(0, separator) === name) {
      return trimmed.slice(separator + 1);
    }
  }
  return undefined;
}

// Build the completion redirect against the resolved public origin, not
// `request.url`. The packaged standalone server binds to 0.0.0.0:3000, so
// `request.url` would leak that unreachable internal authority into the
// browser's Location (see the same guard in proxy.ts). `origin` is the
// header-derived, allowlist-validated public origin from getRequestOrigin().
function redirectResponse(origin: string, path: string): Response {
  const location = new URL(path, origin).toString();
  return new Response(null, {
    status: 303,
    headers: {
      Location: location,
      'Set-Cookie': buildExpiredGitHubConnectCookie(),
    },
  });
}

// NOTE: This GET handler intentionally performs a state-changing DB upsert
// (via `completeGitHubConnect`). GitHub's App Setup URL issues a top-level GET
// redirect after installation, so the side effect on GET is required by that
// flow. It is gated against CSRF by the signed `state` token, the HttpOnly
// nonce cookie, and a re-checked admin membership inside completeGitHubConnect.
//
// GitHub always redirects to this single fixed Setup URL host, regardless of
// which brand host started the flow. This handler is therefore a signed-state
// router: if the flow started on a different (trusted) brand host, it bounces
// the browser there — before any auth check or DB write — so completion happens
// on the origin host where the session and nonce cookies actually live. On the
// origin host (or when no trusted target resolves) it completes as before.
export const GET = integrationsRoute(
  'github/setup',
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const state = url.searchParams.get('state');
    const installationIdRaw = url.searchParams.get('installation_id');
    const setupAction = url.searchParams.get('setup_action');
    const alreadyBounced = url.searchParams.get('bounced') === '1';
    const currentOrigin = (await getRequestOrigin()).origin;

    // Personal "GitHub for cloud" branch (REG-3020). It decides from the
    // verified state alone, before any auth check or DB write, and returns
    // null for anything that is not a verified personal state.
    const personal = await handleGitHubCloudSetup(request, {
      state,
      installationId: installationIdRaw,
      setupAction,
      bounced: alreadyBounced,
      requestOrigin: currentOrigin,
      readCookie: (name) => readCookie(request, name),
    });
    if (personal) {
      return personal;
    }

    // Bounce branch: no auth, no DB write. If the signed state resolves to a
    // trusted origin that is not the current host, forward GitHub's params there.
    // Do not expire the nonce cookie — it is not ours on this host.
    //
    // One-hop guard: the forwarded request carries `bounced=1`. If it is already
    // present we never bounce again, so a misconfigured trusted host (whose proxy
    // makes `getRequestOrigin()` resolve to a different canonical origin, leaving
    // `currentOrigin !== targetOrigin` forever) fails closed into the complete
    // branch instead of ping-ponging the browser indefinitely.
    const targetOrigin = state
      ? resolveGitHubConnectRedirectOrigin(state)
      : null;
    if (!alreadyBounced && targetOrigin && targetOrigin !== currentOrigin) {
      const bounce = new URL('/api/integrations/github/setup', targetOrigin);
      if (installationIdRaw) {
        bounce.searchParams.set('installation_id', installationIdRaw);
      }
      if (setupAction) {
        bounce.searchParams.set('setup_action', setupAction);
      }
      if (state) {
        bounce.searchParams.set('state', state);
      }
      bounce.searchParams.set('bounced', '1');
      return new Response(null, {
        status: 303,
        headers: { Location: bounce.toString() },
      });
    }

    // Complete branch: we are on the origin host (or no trusted target resolved),
    // so the session and nonce cookies are present. Complete exactly as before.
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const installationId = installationIdRaw
      ? Number.parseInt(installationIdRaw, 10)
      : null;
    const cookieNonce = readCookie(request, GITHUB_CONNECT_STATE_COOKIE);

    try {
      const result = await completeGitHubConnect(authResult.user, {
        state,
        installationId,
        cookieNonce,
      });
      // CAN-3412: seed organization projects after the response; this can
      // never fail the connection or change the redirect.
      scheduleOrganizationProjectSeedingAfterGitHubConnect(
        authResult.user,
        result.organizationId,
      );
      // `tab=integrations` is required, not cosmetic: the settings page splits
      // its cards across `?tab=` subtabs and the GitHub connection card lives on
      // Integrations, so landing without it drops the user on General with no
      // sign that the install they just completed took effect.
      return redirectResponse(
        currentOrigin,
        `/organization/${result.orgExternalId}/settings?tab=integrations&github=connected`,
      );
    } catch {
      return redirectResponse(currentOrigin, '/organization?github=error');
    }
  },
);
