import { isCuratedPluginEventRequest } from '@canopy/protocol/plugin-catalog';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { recordCuratedPluginEvent } from '@/lib/curated-plugins/event-service';
import { consumeCuratedPluginEventRateLimit } from '@/lib/curated-plugins/event-rate-limit';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

/** Records a curated plugin install reported by the desktop. */
export const POST = v1Route(
  '[brandNamespace]/plugins/curated/events',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }

    const body: unknown = await request.json().catch(() => null);
    if (!isCuratedPluginEventRequest(body)) {
      return Response.json(
        { error: 'Invalid curated plugin event' },
        { status: 400 },
      );
    }

    const rateLimit = consumeCuratedPluginEventRateLimit(
      request,
      auth.user.apiKeyId,
    );
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Too many curated plugin events' },
        {
          status: 429,
          headers: {
            'Retry-After': String(rateLimit.retryAfterSeconds),
          },
        },
      );
    }

    // A replay answers 200 like the original write: the desktop retried a post
    // that already landed, which is success from the client's point of view.
    await recordCuratedPluginEvent({
      event: body,
      userId: auth.user.id,
      brandKey: brand.id,
    });
    return new Response(null, { status: 204 });
  },
);
