import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  parseCloudSessionFileReadQuery,
  readCloudSessionFile,
  writeCloudSessionFile,
} from '@/lib/cloud/cloud-session-files';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const GET = cloudRoute(
  'chats/[chatId]/files/content',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const parsed = parseCloudSessionFileReadQuery(new URL(request.url));
    if (!parsed.ok) {
      return Response.json(parsed.body, { status: parsed.status });
    }
    if (
      parsed.value.wake === true &&
      request.headers.get(CLOUD_SESSION_WAKE_HEADER) !==
        CLOUD_SESSION_WAKE_HEADER_VALUE
    ) {
      return jsonError(403, 'wake requires same-origin request proof');
    }
    const result = await readCloudSessionFile({
      userId: auth.user.id,
      chatId,
      query: parsed.value,
    });
    return result.ok
      ? Response.json(result.value)
      : Response.json(result.body, { status: result.status });
  },
);

export const PUT = cloudRoute(
  'chats/[chatId]/files/content',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    return writeCloudSessionFile({ userId: auth.user.id, chatId, request });
  },
);
