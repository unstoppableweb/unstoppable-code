import { z } from 'zod';
import { adminRoute } from '@/lib/observability/api-route';
import {
  parseAdminBody,
  requireHostedOperationsAdminApi,
} from '@/lib/admin/route-support';
import {
  getPublishedCampaignConfig,
  publishCampaignConfig,
} from '@/lib/notification-campaigns/config-service';

export const dynamic = 'force-dynamic';

const publishBodySchema = z.object({
  brand: z.string().min(1).max(64),
  config: z.unknown(),
});

export const GET = adminRoute(
  'notification-campaigns/config',
  async (request: Request): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;

    const brand = new URL(request.url).searchParams.get('brand')?.trim();
    if (!brand) {
      return Response.json({ error: 'brand is required' }, { status: 400 });
    }
    return Response.json({ config: await getPublishedCampaignConfig(brand) });
  },
);

export const POST = adminRoute(
  'notification-campaigns/config',
  async (request: Request): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;

    const parsed = await parseAdminBody(request, publishBodySchema);
    if (!parsed.ok) return parsed.response;

    const published = await publishCampaignConfig(
      parsed.data.brand,
      parsed.data.config,
    );
    if (published === null) {
      return Response.json(
        {
          error:
            'Campaign config was rejected: it does not satisfy the wire contract, it carries a literal product name (use {appName}), or the brand is unknown',
        },
        { status: 422 },
      );
    }
    return Response.json(published);
  },
);
