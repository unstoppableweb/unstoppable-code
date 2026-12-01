import { cloudRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import {
  closeWebCoreConnection,
  resolveWebCoreSession,
  webCoreSurfaceUser,
  serveWebCoreMessage,
  WEB_CORE_MESSAGE_MAX_BYTES,
} from '@/lib/web-core/connections';
import {
  readRequestBodyWithLimit,
  RequestBodyTooLargeError,
} from '@/lib/uploads/request-body-limit';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ connectionId: string }>;
}

/** One JSON-RPC message on the connection, answered in the response body. */
export const POST = cloudRoute(
  'core/connections/[connectionId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const session = await resolveWebCoreSession(
      request,
      (await context.params).connectionId,
    );
    if (session instanceof Response) return session;
    let body: unknown = null;
    try {
      const raw = await readRequestBodyWithLimit(
        request,
        WEB_CORE_MESSAGE_MAX_BYTES,
      );
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError)
        return jsonError(413, 'message is too large');
      // An unreadable or malformed body is served as an invalid message.
    }
    const reply = await serveWebCoreMessage(
      session,
      (await context.params).connectionId,
      body,
    );
    if (reply === 'not_found') return jsonError(404, 'not found');
    return reply === null
      ? new Response(null, { status: 202 })
      : Response.json(reply);
  },
  {
    surfaceUser: async (request: Request, context: RouteContext) =>
      webCoreSurfaceUser(request, (await context.params).connectionId),
  },
);

/** Closes the connection; its lease ends with it. */
export const DELETE = cloudRoute(
  'core/connections/[connectionId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const session = await resolveWebCoreSession(
      request,
      (await context.params).connectionId,
    );
    if (session instanceof Response) return session;
    const closed = await closeWebCoreConnection(
      session,
      (await context.params).connectionId,
    );
    return closed
      ? new Response(null, { status: 204 })
      : jsonError(404, 'not found');
  },
  {
    surfaceUser: async (request: Request, context: RouteContext) =>
      webCoreSurfaceUser(request, (await context.params).connectionId),
  },
);
