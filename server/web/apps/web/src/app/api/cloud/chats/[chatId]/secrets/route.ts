import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  listCloudChatSecrets,
  resolveCloudSecretAccess,
} from '@/lib/cloud/cloud-chat-secrets';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const GET = cloudRoute(
  'chats/[chatId]/secrets',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const access = await resolveCloudSecretAccess(auth.user, chatId);
    if (access.kind === 'sign-in-required')
      return Response.json(
        { error: 'Log in to manage secrets.', code: 'SIGN_IN_REQUIRED' },
        { status: 403 },
      );
    if (access.kind !== 'allowed') return jsonError(404, 'chat not found');
    const secrets = await listCloudChatSecrets(access.chat);
    return Response.json(
      {
        chatId: access.chat.chatId,
        secrets: secrets.map(({ name, createdAt, lastUsedAt, expiresAt }) => ({
          name,
          createdAt,
          lastUsedAt,
          expiresAt,
        })),
      },
      { headers: { 'cache-control': 'no-store' } },
    );
  },
);
