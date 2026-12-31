import { cloudLatencyContext } from '@/lib/cloud/cloud-latency';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { getOwnedChat } from '@/lib/cloud/cloud-service';
import {
  CloudWorkspaceDefaultsConflictError,
  WORKSPACE_DEFAULTS_CONFLICT_CODES,
} from '@/lib/cloud/cloud-errors';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import {
  adoptOwnerRequestCatalogBrand,
  resolveOwnChatCapabilityProducerContext,
} from '@/lib/capabilities/cloud-chat-capability-request';
import {
  hotSwapAnswer,
  hotSwapChatCapabilities,
} from '@/lib/capabilities/capability-hot-swap-service';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

export const PUT = cloudRoute(
  'chats/[chatId]/capabilities',
  async (request: Request, context: RouteContext) => {
    return cloudLatencyContext(request, async () => {
      const auth = await getCurrentSessionUser(request);
      if (!auth.ok) return auth.response;
      const { chatId } = await context.params;
      const chat = await getOwnedChat(auth.user.id, chatId);
      if (!chat) return jsonError(404, 'chat not found');

      const parsed = await readJsonObjectBody(request);
      if (!parsed.ok) return parsed.response;
      if (parsed.body.pluginSelections === undefined) {
        return jsonError(400, 'pluginSelections is required');
      }
      const parsedSelections = parsePluginSelectionsInput(
        parsed.body.pluginSelections,
      );
      if (!parsedSelections.ok) {
        return jsonError(400, parsedSelections.error);
      }
      const basedOn = parsed.body.basedOnDefaultsRevision;
      if (
        basedOn !== undefined &&
        (typeof basedOn !== 'string' ||
          basedOn.length === 0 ||
          basedOn.length > 64)
      ) {
        return jsonError(400, 'basedOnDefaultsRevision is invalid');
      }

      const ownerChat = await adoptOwnerRequestCatalogBrand(chat, request);
      const result = await hotSwapChatCapabilities(
        ownerChat,
        parsedSelections.selections,
        () =>
          resolveOwnChatCapabilityProducerContext(
            ownerChat,
            request,
            auth.user,
          ),
        basedOn,
      );
      switch (result.kind) {
        case 'unchanged-empty':
        case 'staged':
          return Response.json(hotSwapAnswer(result));
        case 'producer-response':
          return result.response;
        case 'unauthorized':
          return jsonError(401, 'unauthorized');
        case 'bundle-too-large':
          return jsonError(413, result.message);
        case 'conflict':
          return jsonError(409, result.message);
        case 'defaults-changed': {
          const refusal = new CloudWorkspaceDefaultsConflictError(
            WORKSPACE_DEFAULTS_CONFLICT_CODES.changed,
          );
          return Response.json(
            { error: { code: refusal.code, message: refusal.message } },
            { status: refusal.status },
          );
        }
      }
    });
  },
);
