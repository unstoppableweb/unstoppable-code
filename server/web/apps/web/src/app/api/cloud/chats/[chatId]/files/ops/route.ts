import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { mutateCloudSessionPath } from '@/lib/cloud/cloud-session-files';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const POST = cloudRoute(
  'chats/[chatId]/files/ops',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    if (
      new URL(request.url).searchParams.get('wake') === 'true' &&
      request.headers.get(CLOUD_SESSION_WAKE_HEADER) !==
        CLOUD_SESSION_WAKE_HEADER_VALUE
    ) {
      return jsonError(403, 'wake requires same-origin request proof');
    }
    return mutateCloudSessionPath({ userId: auth.user.id, chatId, request });
  },
);
