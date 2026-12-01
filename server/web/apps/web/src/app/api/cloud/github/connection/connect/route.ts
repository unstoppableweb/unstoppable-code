import { connectGitHubCloud } from '@/lib/github/cloud-connection';
import {
  gitHubCloudErrorResponse,
  gitHubCloudJson,
  gitHubCloudRoutingRejectionResponse,
  readGitHubCloudConnectBody,
  readGitHubCloudRequestFacts,
  requireGitHubCloudUser,
} from '@/lib/github/cloud-connection-route';
import { resolveGitHubCloudInstallRouting } from '@/lib/github/cloud-install-state';
import { cloudRoute } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'github/connection/connect';

/**
 * Explicit Connect (or Add account) for GitHub for cloud (REG-3020).
 *
 * Body: `{ returnTo?: string, intent?: 'connect' | 'install' | 'identity', continuationGeneration?: number }`. The
 * session decides the user; the server derives where the install completes and
 * returns (Task 8 routing, from the raw `Host` and the browser `Origin`, never
 * from the body). In a split deployment the browser must call this on the
 * backend host with credentials so the nonce cookie lands on the completion
 * host; the proxy's CORS/CSRF Origin guard runs before this handler and the
 * routing check below enforces the exact allowed client origin.
 *
 * The nonce cookie is set only from the service result, and only for
 * `next: 'install'`: the service has stored its pending state by then.
 */
export const POST = cloudRoute(ENDPOINT, async (request: Request) => {
  const gate = await requireGitHubCloudUser(request, {
    requireCloudGit: true,
  });
  if (!gate.ok) return gate.response;
  const context = { endpoint: ENDPOINT, method: 'POST' };
  try {
    const routing = resolveGitHubCloudInstallRouting({
      ...(await readGitHubCloudRequestFacts(request)),
      originHeader: request.headers.get('origin'),
    });
    if (!routing.ok) {
      return gitHubCloudRoutingRejectionResponse(routing.reason, context);
    }
    const parsed = await readGitHubCloudConnectBody(request);
    if (!parsed.ok) return parsed.response;
    const result = await connectGitHubCloud(
      { id: gate.user.id },
      { routing: routing.routing, ...parsed.body },
    );
    return gitHubCloudJson(result.body, {
      setCookie:
        result.body.next === 'install' ? result.stateCookie : undefined,
    });
  } catch (error) {
    return gitHubCloudErrorResponse(error, context);
  }
});
