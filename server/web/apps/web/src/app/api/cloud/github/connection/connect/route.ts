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
