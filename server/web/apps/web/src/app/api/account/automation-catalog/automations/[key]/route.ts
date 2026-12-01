import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { getCurrentSessionUser } from '@/lib/session-user';
import { requireBrandForRequest } from '@/lib/brand';
import { accountRoute } from '@/lib/observability/api-route';
import { getCuratedAutomation } from '@/lib/curated-automations/catalog-service';
import { automationCatalogErrorResponse } from '@/lib/curated-automations/admin/errors';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ key: string }>;
}

export const GET = accountRoute(
  'account/automation-catalog/automations/[key]',
  async (request: Request, { params }: Context): Promise<Response> => {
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
      const result = await getCuratedAutomation(brand.id, (await params).key);
      return Response.json(result, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return automationCatalogErrorResponse(error);
    }
  },
);
