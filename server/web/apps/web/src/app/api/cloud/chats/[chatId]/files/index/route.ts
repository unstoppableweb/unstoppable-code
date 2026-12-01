import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { indexCloudSessionFiles } from '@/lib/cloud/cloud-session-files';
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
  'chats/[chatId]/files/index',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const url = new URL(request.url);
    if (
      url.searchParams.get('wake') === 'true' &&
      request.headers.get(CLOUD_SESSION_WAKE_HEADER) !==
        CLOUD_SESSION_WAKE_HEADER_VALUE
    ) {
      return jsonError(403, 'wake requires same-origin request proof');
    }
    return indexCloudSessionFiles({
      userId: auth.user.id,
      chatId,
      url,
    });
  },
);
