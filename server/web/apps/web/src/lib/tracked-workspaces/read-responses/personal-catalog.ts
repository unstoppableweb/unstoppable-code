import { getCurrentSessionUser } from '@/lib/session-user';
import { bearerErrorResponse } from '@/lib/tracked-workspaces/bearer-support';
import { listPersonalCatalog } from '@/lib/tracked-workspaces/personal-catalog-service';

export async function respondPersonalCatalog(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  try {
    return Response.json(
      { projects: await listPersonalCatalog(auth.user) },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return bearerErrorResponse(error);
  }
}
