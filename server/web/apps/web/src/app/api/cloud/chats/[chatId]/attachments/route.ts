import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import {
  CloudChatAttachmentError,
  listCloudChatAttachments,
  uploadCloudChatAttachment,
} from '@/lib/cloud/cloud-chat-attachments';
import { cloudRoute } from '@/lib/observability/api-route';
import {
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
} from '@/lib/uploads/request-body-limit';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/**
 * The chat's attachment inventory for the Activity panel's Attachments section
 * (REG-2871 C2). Attachments are blob-backed, so unlike the sandbox file
 * routes there is no wake header and no spendability check here.
 *
 * Auth posture matches its POST/DELETE siblings: `cloudRoute` admits browser
 * guests (REG-2784), and this second resolution then default-denies them, so
 * the attachment family stays signed-in-only end to end.
 */
export const GET = cloudRoute(
  'chats/[chatId]/attachments',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (CLOUD_CHAT_CAPABILITIES.chatAttachments !== true) {
      return jsonError(404, 'not found');
    }
    const { chatId } = await context.params;
    try {
      const attachments = await listCloudChatAttachments({
        userId: auth.user.id,
        chatId,
        signal: request.signal,
      });
      return Response.json({ attachments });
    } catch (error) {
      return attachmentErrorResponse(error);
    }
  },
);

export const POST = cloudRoute(
  'chats/[chatId]/attachments',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (CLOUD_CHAT_CAPABILITIES.chatAttachments !== true) {
      return jsonError(404, 'not found');
    }
    const { chatId } = await context.params;
    try {
      const attachment = await uploadCloudChatAttachment({
        userId: auth.user.id,
        chatId,
        request,
      });
      return Response.json(attachment, { status: 201 });
    } catch (error) {
      return attachmentErrorResponse(error);
    }
  },
);

export function attachmentErrorResponse(error: unknown): Response {
  if (error instanceof RequestBodyTooLargeError) {
    return jsonError(413, 'attachment is too large');
  }
  if (error instanceof RequestBodyTimeoutError) {
    return jsonError(408, 'attachment upload timed out');
  }
  if (error instanceof CloudChatAttachmentError) {
    return Response.json(
      { error: error.message, ...(error.code ? { code: error.code } : {}) },
      {
        status: error.status,
        headers:
          error.retryAfterSeconds === undefined
            ? undefined
            : { 'Retry-After': String(error.retryAfterSeconds) },
      },
    );
  }
  if (error instanceof CoreApiError && error.status < 500) {
    return Response.json(
      typeof error.body === 'object' && error.body !== null
        ? error.body
        : { error: error.message },
      { status: error.status },
    );
  }
  throw error;
}
