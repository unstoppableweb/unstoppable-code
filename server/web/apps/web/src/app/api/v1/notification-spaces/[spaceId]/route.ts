import { setSpaceNotificationPreferenceSchema } from '@canopy/protocol/space-notifications';
import { v1Route } from '@/lib/observability/api-route';
import {
  getSpaceNotificationPolicy,
  setSpaceNotificationPreference,
} from '@/lib/space-notifications/service';
import {
  notificationCursor,
  notificationPrincipal,
  notificationResponse,
} from '@/lib/space-notifications/http';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';
interface Context {
  params: Promise<{ spaceId: string }>;
}
export const GET = v1Route(
  'notification-spaces/[spaceId]',
  async (request: Request, context: Context): Promise<Response> => {
    const user = await notificationPrincipal(request);
    if (user instanceof Response) return user;
    const { spaceId } = await context.params;
    const cursor = notificationCursor(
      new URL(request.url).searchParams.get('afterRevision'),
    );
    if (cursor === null)
      return Response.json({ error: 'Invalid revision' }, { status: 400 });
    return notificationResponse(() =>
      getSpaceNotificationPolicy(user, spaceId, cursor),
    );
  },
);
export const PATCH = v1Route(
  'notification-spaces/[spaceId]',
  async (request: Request, context: Context): Promise<Response> => {
    const user = await notificationPrincipal(request);
    if (user instanceof Response) return user;
    const { spaceId } = await context.params;
    let body: unknown;
    try {
      body = JSON.parse(await readBoundedRequestText(request, 4096));
    } catch (error) {
      return Response.json(
        { error: 'Invalid request body' },
        { status: error instanceof RequestBodyTooLargeError ? 413 : 400 },
      );
    }
    const parsed = setSpaceNotificationPreferenceSchema.safeParse(body);
    if (!parsed.success)
      return Response.json(
        { error: 'Invalid preference or revision' },
        { status: 400 },
      );
    return notificationResponse(() =>
      setSpaceNotificationPreference(user, spaceId, parsed.data),
    );
  },
);
