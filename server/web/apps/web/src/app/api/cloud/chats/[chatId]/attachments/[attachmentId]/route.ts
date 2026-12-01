import { deleteCloudChatAttachment } from '@/lib/cloud/cloud-chat-attachments';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { attachmentErrorResponse } from '../route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string; attachmentId: string }>;
}

export const DELETE = cloudRoute(
  'chats/[chatId]/attachments/[attachmentId]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (CLOUD_CHAT_CAPABILITIES.chatAttachments !== true) {
      return jsonError(404, 'not found');
    }
    const { chatId, attachmentId } = await context.params;
    try {
      await deleteCloudChatAttachment({
        userId: auth.user.id,
        chatId,
        attachmentId,
        signal: request.signal,
      });
      return new Response(null, { status: 204 });
    } catch (error) {
      return attachmentErrorResponse(error);
    }
  },
);
