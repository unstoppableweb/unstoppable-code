import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { requireBrandForRequest } from '@/lib/brand';
import { automationCatalogErrorResponse } from '@/lib/curated-automations/admin/errors';
import { listCuratedAutomations } from '@/lib/curated-automations/catalog-service';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { getCurrentSessionUser } from '@/lib/session-user';

/**
 * `GET /api/account/automation-catalog/automations`. The route handler and the
 * server-rendered first screen share this responder, so the read has one
 * authorization path and one reader.
 */
export async function respondCuratedAutomations(
  request: Request,
): Promise<Response> {
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await isRemoteControlEntitledForBrowserUser(auth.user))) {
    return Response.json(
      { error: `${REMOTE_CONTROL_LABEL} is not available.` },
      { status: 404 },
    );
  }
  try {
    const result = await listCuratedAutomations(
      brand.id,
      new URL(request.url).searchParams,
    );
    return Response.json(result, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return automationCatalogErrorResponse(error);
  }
}
