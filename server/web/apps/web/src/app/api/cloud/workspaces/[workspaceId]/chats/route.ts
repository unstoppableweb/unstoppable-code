import { after } from 'next/server';
import {
  cloudLatencyContext,
  measureCloudLatency,
  recordCloudLatency,
} from '@/lib/cloud/cloud-latency';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { cloudChatCreateErrorResponse } from '@/lib/cloud/cloud-chat-create-error-response';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { CloudChatActorInputError } from '@/lib/cloud/cloud-chat-actor';
import { createCloudChatForActor } from '@/lib/cloud/cloud-chat-create-for-actor';
import { parseCloudChatCreateRequest } from '@/lib/cloud/cloud-chat-create-request';
import { resolveCloudRequestClient } from '@/lib/product-activity/client-surface';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const POST = cloudRoute(
  'workspaces/[workspaceId]/chats',
  async (request: Request, context: RouteContext) => {
    return cloudLatencyContext(request, async () => {
      const auth = await measureCloudLatency('auth', {}, () =>
        getCurrentSessionUser(request, {
          allowAnonymous: true,
        }),
      );
      if (!auth.ok) return auth.response;
      const { workspaceId } = await context.params;

      // Every field is optional, so an absent body is fine — but a body that was
      // sent and did not parse is rejected rather than silently provisioning a
      // chat (and its Core session) from fields that never arrived.
      const parsed = await readJsonObjectBody(request);
      if (!parsed.ok) return parsed.response;
      const createRequest = parseCloudChatCreateRequest(parsed.body);
      if (!createRequest.ok) return jsonError(400, createRequest.error);

      try {
        const result = await createCloudChatForActor(
          {
            kind: 'session',
            user: auth.user,
            request,
            client: resolveCloudRequestClient(request.headers),
          },
          { workspaceId, ...createRequest.request },
          { after },
        );
        if (result.kind === 'producer-response') return result.response;
        if (result.kind === 'unauthorized')
          return jsonError(401, 'unauthorized');
        const { chat, capabilityWarnings, itemGroups, warnings } = result;
        recordCloudLatency('create_response_ready', {
          workspaceId,
          chatId: chat.externalId,
        });
        return Response.json(
          {
            chat,
            ...(itemGroups === undefined ? {} : { itemGroups }),
            ...(capabilityWarnings === undefined ? {} : { capabilityWarnings }),
            ...(warnings.length > 0 ? { warnings } : {}),
          },
          { status: 201 },
        );
      } catch (error) {
        if (error instanceof CloudChatActorInputError) {
          return jsonError(error.status, error.message);
        }
        const response = cloudChatCreateErrorResponse(error);
        if (response !== null) return response;
        throw error;
      }
    });
  },
);
