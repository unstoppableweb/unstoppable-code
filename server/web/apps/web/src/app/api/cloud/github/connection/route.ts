import {
  disconnectGitHubCloud,
  getGitHubCloudConnection,
  projectGitHubCloudConnection,
} from '@/lib/github/cloud-connection';
import {
  gitHubCloudBestEffort,
  gitHubCloudErrorResponse,
  gitHubCloudJson,
  requireGitHubCloudUser,
} from '@/lib/github/cloud-connection-route';
import { cloudRoute } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'github/connection';

export const GET = cloudRoute(ENDPOINT, async (request: Request) => {
  const gate = await requireGitHubCloudUser(request, {
    requireCloudGit: true,
  });
  if (!gate.ok) return gate.response;
  try {
    return gitHubCloudJson(await getGitHubCloudConnection(gate.user.id));
  } catch (error) {
    return gitHubCloudErrorResponse(error, {
      endpoint: ENDPOINT,
      method: 'GET',
    });
  }
});

export const DELETE = cloudRoute(ENDPOINT, async (request: Request) => {
  const gate = await requireGitHubCloudUser(request, {
    requireCloudGit: false,
  });
  if (!gate.ok) return gate.response;
  const context = { endpoint: ENDPOINT, method: 'DELETE' };
  try {
    await disconnectGitHubCloud(gate.user.id);
  } catch (error) {
    return gitHubCloudErrorResponse(error, context);
  }
  const connection = await gitHubCloudBestEffort(
    () => getGitHubCloudConnection(gate.user.id),
    'github_cloud.disconnect_projection_unavailable',
    context,
  );
  return gitHubCloudJson(connection ?? projectGitHubCloudConnection(null));
});
