import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { keepaliveCloudSessionTerminal } from '@/lib/cloud/cloud-session-terminal';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
interface RouteContext {
  params: Promise<{ chatId: string }>;
}
export const POST = cloudRoute(
  'chats/[chatId]/terminal/keepalive',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    return keepaliveCloudSessionTerminal({
      userId: auth.user.id,
      chatId,
      request,
    });
  },
);
