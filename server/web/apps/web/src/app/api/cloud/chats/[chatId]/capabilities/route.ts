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

/**
 * Hot-swap a cloud chat's capability selections (REG-2782). The body carries
 * the chat's desired effective selection; the service splits it into
 * overrides against the workspace defaults (REG-3015). Thin transport
 * adapter: auth + ownership, body-shape validation, one
 * `hotSwapChatCapabilities` call, and the serialization of its typed result —
 * the swap semantics (revert-vs-stage decision, bundle resolution and
 * persistence, race recovery, resulting-bundle details) live in the service.
 * Producer-context resolution is request-scoped, so it rides in as a thunk
 * the service invokes only when the swap actually resolves selections.
 */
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
      // The defaults the picker showed (CAN-9977); absent from older clients.
      const basedOn = parsed.body.basedOnDefaultsRevision;
      if (
        basedOn !== undefined &&
        (typeof basedOn !== 'string' ||
          basedOn.length === 0 ||
          basedOn.length > 64)
      ) {
        return jsonError(400, 'basedOnDefaultsRevision is invalid');
      }

      // The owner's save gives a chat without a catalog brand this request's
      // (REG-3042); the bundle is then built against the chat's brand.
      const ownerChat = await adoptOwnerRequestCatalogBrand(chat, request);
      const result = await hotSwapChatCapabilities(
        ownerChat,
        parsedSelections.selections,
        // Only a chat still without a brand needs this request's; a host that
        // maps to none then propagates its own 404 rather than a 401.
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
