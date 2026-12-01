import { personalAiGatewayUpdateSchema } from '@canopy/protocol/model-gateway';
import { v1Route } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import {
  readPersonalAiGateway,
  updatePersonalAiGateway,
} from '@/lib/model-gateway/service';

export const dynamic = 'force-dynamic';
export const GET = v1Route(
  'settings/ai-gateway',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(await readPersonalAiGateway(auth.user), {
        headers: { 'cache-control': 'private, no-store' },
      });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
export const PATCH = v1Route(
  'settings/ai-gateway',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const body = await parseJsonBody(request, { maxBytes: 512 * 1024 });
    if (!body.ok) return body.response;
    const input = personalAiGatewayUpdateSchema.safeParse(body.body);
    if (!input.success) return jsonError(400, 'AI gateway update is invalid.');
    try {
      return Response.json(
        await updatePersonalAiGateway(auth.user, input.data),
        { headers: { 'cache-control': 'private, no-store' } },
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
