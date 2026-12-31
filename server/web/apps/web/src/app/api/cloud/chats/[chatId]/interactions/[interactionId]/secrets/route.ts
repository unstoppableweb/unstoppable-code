import { CoreChatSecretRequestSubmitParamsSchema } from '@canopy/protocol/canopy-core';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  resolveCloudSecretAccess,
  submitCloudChatSecrets,
} from '@/lib/cloud/cloud-chat-secrets';
import { INTERACTION_ALREADY_RESOLVED } from '@/lib/cloud/agent-interaction-wire';
import { SECRET_REQUEST_INVALID } from '@/lib/cloud/agent-secret-wire';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string; interactionId: string }>;
}

const bodySchema = CoreChatSecretRequestSubmitParamsSchema.omit({
  chatId: true,
  interactionId: true,
});

const NO_STORE = { 'cache-control': 'no-store' } as const;

function refusal(status: number, error: string, extra: object = {}): Response {
  return Response.json({ error, ...extra }, { status, headers: NO_STORE });
}

export const POST = cloudRoute(
  'chats/[chatId]/interactions/[interactionId]/secrets',
  async (request: Request, context: RouteContext) => {
    const { chatId, interactionId } = await context.params;
    if (interactionId.trim().length === 0 || interactionId.length > 512)
      return jsonError(400, 'invalid interactionId');
    const body = bodySchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return refusal(400, 'invalid secret submission');
    if (body.data.action === 'decline' && body.data.values !== undefined)
      return refusal(400, 'invalid secret submission');
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const access = await resolveCloudSecretAccess(auth.user, chatId);
    switch (access.kind) {
      case 'not-found':
        return refusal(404, 'chat not found');
      case 'sign-in-required':
        return refusal(403, 'Log in to provide secrets.', {
          code: 'SIGN_IN_REQUIRED',
        });
      case 'allowed':
        break;
    }
    const result = await submitCloudChatSecrets(
      access.chat,
      {
        interactionId,
        submissionId: body.data.submissionId,
        action: body.data.action,
        ...(body.data.values === undefined ? {} : { values: body.data.values }),
      },
      auth.user.externalId,
    );
    switch (result.kind) {
      case 'settled':
        return Response.json(
          {
            chatId: access.chat.chatId,
            interactionId: result.interactionId,
            status: result.status,
            secrets: result.secrets,
          },
          { headers: NO_STORE },
        );
      case 'not-found':
        return refusal(404, 'secret request not found');
      case 'already-resolved':
        return refusal(409, 'This was already answered or has ended.', {
          code: INTERACTION_ALREADY_RESOLVED,
        });
      case 'invalid':
        return refusal(422, 'A value was refused.', {
          code: SECRET_REQUEST_INVALID,
          details: { field: result.field, reason: result.reason },
        });
    }
  },
);
