import { v1Route } from '@/lib/observability/api-route';
import { requireBrandForRoute } from '@/lib/brand';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import {
  consumeShareHandoffRateLimit,
  parseShareHandoffEvent,
  recordShareHandoffEvent,
} from '@/lib/share-analytics/handoff-events';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

/**
 * Desktop-handoff funnel beacon (CAN-2361): accepts CTA_CLICKED from the web
 * share pages (same-origin sendBeacon, session cookie when present) and
 * APP_OPENED / INSTALLED / TRY_NOW from the desktop app (`csk_` bearer when
 * signed in; anonymous accepted deliberately so signed-out opens still
 * count). Fire-and-forget semantics server-side too: a valid event always
 * returns 202, and the insert itself never rejects.
 */
export const POST = v1Route(
  '[brandNamespace]/share-events/desktop-handoff',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    if (consumeShareHandoffRateLimit(request)) {
      return Response.json({ error: 'Too many requests' }, { status: 429 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const event = parseShareHandoffEvent(body);
    if (!event) {
      return Response.json(
        { error: 'Invalid share handoff event' },
        { status: 400 },
      );
    }

    // Best-effort actor attribution: desktop bearer first, then the web
    // session cookie (CTA beacons). Anonymous is a supported outcome, never
    // an error.
    let actorUserId: number | null = null;
    try {
      const bearer = await getCurrentCanopyApiUser(request);
      if (bearer.ok) {
        actorUserId = bearer.user.id;
      } else {
        const sessionUser = await getCanopyApiUserForWebSession(
          request.headers,
        );
        actorUserId = sessionUser?.id ?? null;
      }
    } catch {
      actorUserId = null;
    }

    await recordShareHandoffEvent(event, actorUserId);
    return Response.json({ accepted: true }, { status: 202 });
  },
);
