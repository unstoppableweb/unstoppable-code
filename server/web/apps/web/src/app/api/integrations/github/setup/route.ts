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

export const GET = integrationsRoute(
  'github/setup',
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const state = url.searchParams.get('state');
    const installationIdRaw = url.searchParams.get('installation_id');
    const setupAction = url.searchParams.get('setup_action');
    const alreadyBounced = url.searchParams.get('bounced') === '1';
    const currentOrigin = (await getRequestOrigin()).origin;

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
      scheduleOrganizationProjectSeedingAfterGitHubConnect(
        result.organizationId,
      );
      return redirectResponse(
        currentOrigin,
        `/organization/${result.orgExternalId}/settings?tab=integrations&github=connected`,
      );
    } catch {
      return redirectResponse(currentOrigin, '/organization?github=error');
    }
  },
);
