import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import {
  deliverableErrorResponse,
  downloadCloudChatDeliverable,
} from '@/lib/cloud/cloud-chat-deliverables';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string; deliverableId: string }>;
}

const FORWARDED_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
] as const;

export const GET = cloudRoute(
  'chats/[chatId]/deliverables/[deliverableId]/content',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    if (CLOUD_CHAT_CAPABILITIES.chatDeliverables !== true) {
      return jsonError(404, 'not found');
    }
    const { chatId, deliverableId } = await context.params;
    try {
      const upstream = await downloadCloudChatDeliverable({
        userId: auth.user.id,
        chatId,
        deliverableId,
        signal: request.signal,
      });
      const headers = new Headers({ 'cache-control': 'private, no-store' });
      for (const name of FORWARDED_HEADERS) {
        const value = upstream.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      return new Response(upstream.body, { status: 200, headers });
    } catch (error) {
      return deliverableErrorResponse(error);
    }
  },
);
