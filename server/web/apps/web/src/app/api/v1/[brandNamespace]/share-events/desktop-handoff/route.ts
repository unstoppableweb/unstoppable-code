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
