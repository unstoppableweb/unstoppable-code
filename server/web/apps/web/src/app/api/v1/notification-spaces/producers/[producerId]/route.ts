import { syncProducerSpaceNotificationsSchema } from '@canopy/protocol/space-notifications';
import { v1Route } from '@/lib/observability/api-route';
import { syncProducerNotificationSpaces } from '@/lib/space-notifications/service';
import {
  notificationPrincipal,
  notificationResponse,
} from '@/lib/space-notifications/http';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';

interface Context {
  params: Promise<{ producerId: string }>;
}

/** The desktop registers its own spaces and reads their saved choices. */
export const POST = v1Route(
  'notification-spaces/producers/[producerId]',
  async (request: Request, context: Context): Promise<Response> => {
    const user = await notificationPrincipal(request);
    if (user instanceof Response) return user;
    const { producerId } = await context.params;
    if (producerId.length === 0 || producerId.length > 128)
      return Response.json({ error: 'Invalid producer' }, { status: 400 });
    let body: unknown;
    try {
      body = JSON.parse(await readBoundedRequestText(request, 256 * 1024));
    } catch (error) {
      return Response.json(
        { error: 'Invalid request body' },
        { status: error instanceof RequestBodyTooLargeError ? 413 : 400 },
      );
    }
    const parsed = syncProducerSpaceNotificationsSchema.safeParse(body);
    if (!parsed.success)
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    return notificationResponse(() =>
      syncProducerNotificationSpaces(user, producerId, parsed.data),
    );
  },
);
