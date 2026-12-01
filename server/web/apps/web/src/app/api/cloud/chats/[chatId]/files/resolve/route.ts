import { resolveCloudSessionFileLink } from '@/lib/cloud/cloud-session-files';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const GET = cloudRoute(
  'chats/[chatId]/files/resolve',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;

    const href = new URL(request.url).searchParams.get('href');
    if (href === null || href.length === 0 || href.length > 4096) {
      return jsonError(400, 'invalid href');
    }

    const { chatId } = await context.params;
    const result = await resolveCloudSessionFileLink({
      userId: auth.user.id,
      chatId,
      href,
    });
    return result.ok
      ? Response.json(result.value)
      : Response.json(result.body, { status: result.status });
  },
);
