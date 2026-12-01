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

/**
 * Hub authoring for activation campaign config (CAN-2765).
 *
 * The path is `notification-campaigns/config` and publish is POST rather than
 * PUT so this fits the internal hub's admin proxy, which forwards only
 * allowlisted `<root>/<collection>` pairs and exports no PUT handler. A
 * single-segment PUT route would be unreachable from the hub UI, and bending
 * that proxy -- whose path matching is the security boundary between a
 * browser session and a service-account key -- is the wrong side to change.
 *
 * Deliberately NOT gated on `canopy-notification-campaign-config-enabled`,
 * matching the curated plugin catalog: the hub has to be able to stage and
 * review content while the public endpoint is still dark.
 *
 * The body is only shape-checked here. `publishCampaignConfig` runs the same
 * parser desktop does, so authoring cannot store a document that desktop would
 * silently reject — the author gets a 422 instead of a config that looks
 * published and never applies.
 */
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
      // The document failed the shared parser, carries a literal product
      // name, or names an unknown brand. All three mean "this would not have
      // served", which is worth surfacing at authoring time rather than as a
      // silent desktop fallback.
      return Response.json(
        {
          // Names all three reasons: an author whose only mistake was writing
          // a product name should not read this as a schema error.
          error:
            'Campaign config was rejected: it does not satisfy the wire contract, it carries a literal product name (use {appName}), or the brand is unknown',
        },
        { status: 422 },
      );
    }
    return Response.json(published);
  },
);
