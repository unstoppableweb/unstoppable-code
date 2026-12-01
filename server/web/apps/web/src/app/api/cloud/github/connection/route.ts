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

/**
 * The user's stored GitHub-for-cloud connection projection (REG-3020). It is
 * not live authorization: Settings follows it with `install-verify`, and
 * callers re-verify the repository and permission before any grant.
 */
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

/**
 * Disconnect. Stays callable while Cloud Git is off so a user can always
 * clean up.
 *
 * The disconnect itself is the only step that can fail the request. Once it has
 * succeeded, everything after it is best effort and can never turn it into an
 * error. If the projection cannot be re-read, the response is the disconnected
 * projection the successful write just produced (the next GET reflects any
 * later Connect). Never clear the shared install nonce cookie here: the write
 * already invalidated the old nonce and generation, and a late response could
 * otherwise delete a newer Connect's cookie.
 */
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
