import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import { bearerErrorResponse } from '@/lib/tracked-workspaces/bearer-support';
import { removePersonalCatalog } from '@/lib/tracked-workspaces/personal-catalog-service';
import { respondPersonalCatalog } from '@/lib/tracked-workspaces/read-responses/personal-catalog';

async function handleDelete(request: Request): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await isCanopyOrgProjectsEnabledForBrowserUser(auth.user)))
    return jsonError(404, 'Not found');
  try {
    return Response.json(await removePersonalCatalog(auth.user), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return bearerErrorResponse(error);
  }
}
export const GET = accountRoute('projects/personal', respondPersonalCatalog);
export const DELETE = accountRoute('projects/personal', handleDelete);
