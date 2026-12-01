import { CoreChatSecretNameSchema } from '@canopy/protocol/canopy-core';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  resolveCloudSecretAccess,
  revokeCloudChatSecret,
} from '@/lib/cloud/cloud-chat-secrets';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string; name: string }>;
}

/**
 * Revokes one secret the chat's agent holds, from its Secrets chip, as
 * `core.chat.secret.revoke` does over the web core. Revoking a revoked
 * secret answers the same; a name the chat never held is 404.
 */
export const DELETE = cloudRoute(
  'chats/[chatId]/secrets/[name]',
  async (request: Request, context: RouteContext) => {
    const { chatId, name } = await context.params;
    if (!CoreChatSecretNameSchema.safeParse(name).success)
      return jsonError(400, 'invalid secret name');
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const access = await resolveCloudSecretAccess(auth.user, chatId);
    if (access.kind === 'sign-in-required')
      return Response.json(
        { error: 'Sign in to manage secrets.', code: 'SIGN_IN_REQUIRED' },
        { status: 403 },
      );
    if (access.kind !== 'allowed') return jsonError(404, 'chat not found');
    if (!(await revokeCloudChatSecret(access.chat, name)))
      return jsonError(404, 'secret not found');
    return Response.json({ chatId: access.chat.chatId, name, revoked: true });
  },
);
