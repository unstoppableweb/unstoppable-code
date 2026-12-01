import { CloudRepositoryError } from '@/lib/cloud/cloud-repository-errors';
import { cloudRepositoryErrorResponse } from '@/lib/cloud/cloud-repository-responses';
import { cloudRepositoryRouteErrorResponse } from '@/lib/cloud/cloud-repository-route';
import {
  gitHubCloudJson,
  requireGitHubCloudUser,
} from '@/lib/github/cloud-connection-route';
import { getGitHubCloudRepositoryCreationCapability } from '@/lib/github/cloud-repository-listing';
import { parseGitHubCloudInstallationQuery } from '@/lib/github/cloud-repository-listing-contracts';
import { cloudRoute } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENDPOINT = 'github/repositories/creation-capability';

/**
 * Whether Create new may run under one installation right now (REG-3021):
 * `?installationId=`. Evaluated from fresh GitHub evidence on every request,
 * never stored or cached; the create itself checks again before its POST.
 */
export const GET = cloudRoute(ENDPOINT, async (request: Request) => {
  const gate = await requireGitHubCloudUser(request, {
    requireCloudGit: true,
  });
  if (!gate.ok) return gate.response;
  const parsed = parseGitHubCloudInstallationQuery(
    new URL(request.url).searchParams,
  );
  if (!parsed.ok) {
    return cloudRepositoryErrorResponse(
      new CloudRepositoryError('cloud-repository-request-invalid'),
    );
  }
  try {
    return gitHubCloudJson(
      await getGitHubCloudRepositoryCreationCapability(
        gate.user.id,
        parsed.installationId,
      ),
    );
  } catch (error) {
    return cloudRepositoryRouteErrorResponse(error, {
      endpoint: ENDPOINT,
      method: 'GET',
    });
  }
});
