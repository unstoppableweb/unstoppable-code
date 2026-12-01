import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import {
  deliverableErrorResponse,
  listCloudChatDeliverables,
} from '@/lib/cloud/cloud-chat-deliverables';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const GET = cloudRoute(
  'chats/[chatId]/deliverables',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    if (CLOUD_CHAT_CAPABILITIES.chatDeliverables !== true) {
      return jsonError(404, 'not found');
    }
    const { chatId } = await context.params;
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get('limit');
    const parsedLimit = rawLimit === null ? undefined : Number(rawLimit);
    if (
      parsedLimit !== undefined &&
      (!Number.isSafeInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > 100)
    ) {
      return jsonError(400, 'limit must be an integer between 1 and 100');
    }
    try {
      const page = await listCloudChatDeliverables({
        userId: auth.user.id,
        chatId,
        ...(parsedLimit === undefined ? {} : { limit: parsedLimit }),
        ...(url.searchParams.has('cursor')
          ? { cursor: url.searchParams.get('cursor') ?? '' }
          : {}),
        signal: request.signal,
      });
      return Response.json(page);
    } catch (error) {
      return deliverableErrorResponse(error);
    }
  },
);
