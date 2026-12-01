import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { bearerErrorResponse } from '@/lib/tracked-workspaces/bearer-support';
import { listPersonalCatalog } from '@/lib/tracked-workspaces/personal-catalog-service';

/**
 * `GET /api/account/projects/personal`. The route handler and the
 * server-rendered first screen share this responder, so the read has one
 * authorization path and one reader.
 */
export async function respondPersonalCatalog(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await isCanopyOrgProjectsEnabledForBrowserUser(auth.user)))
    return jsonError(404, 'Not found');
  try {
    return Response.json(
      { projects: await listPersonalCatalog(auth.user) },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return bearerErrorResponse(error);
  }
}
