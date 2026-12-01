import { z } from 'zod';
import { v1Route } from '@/lib/observability/api-route';
import {
  listNotificationSpaces,
  registerNotificationSpace,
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

export const GET = v1Route(
  'notification-spaces',
  async (request: Request): Promise<Response> => {
    const user = await notificationPrincipal(request);
    if (user instanceof Response) return user;
    const cursor = notificationCursor(
      new URL(request.url).searchParams.get('cursor'),
    );
    if (cursor === null)
      return Response.json({ error: 'Invalid cursor' }, { status: 400 });
    return notificationResponse(() => listNotificationSpaces(user, cursor));
  },
);
export const POST = v1Route(
  'notification-spaces',
  async (request: Request): Promise<Response> => {
    const user = await notificationPrincipal(request);
    if (user instanceof Response) return user;
    let body: unknown;
    try {
      body = JSON.parse(await readBoundedRequestText(request, 4096));
    } catch (error) {
      return Response.json(
        { error: 'Invalid request body' },
        { status: error instanceof RequestBodyTooLargeError ? 413 : 400 },
      );
    }
    const parsed = z
      .object({ worktreeId: z.string().max(128) })
      .strict()
      .safeParse(body);
    if (!parsed.success)
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    return notificationResponse(() =>
      registerNotificationSpace(user, parsed.data.worktreeId),
    );
  },
);
