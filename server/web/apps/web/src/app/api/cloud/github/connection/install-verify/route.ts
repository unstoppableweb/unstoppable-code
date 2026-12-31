import { verifyGitHubCloudInstallations } from '@/lib/github/cloud-connection';
import {
  gitHubCloudErrorResponse,
  gitHubCloudJson,
  requireGitHubCloudUser,
} from '@/lib/github/cloud-connection-route';
import { cloudRoute } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'github/connection/install-verify';

export const POST = cloudRoute(ENDPOINT, async (request: Request) => {
  const gate = await requireGitHubCloudUser(request, {
    requireCloudGit: true,
  });
  if (!gate.ok) return gate.response;
  try {
    return gitHubCloudJson(await verifyGitHubCloudInstallations(gate.user.id));
  } catch (error) {
    return gitHubCloudErrorResponse(error, {
      endpoint: ENDPOINT,
      method: 'POST',
    });
  }
});
