import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  publishSkillPublicShare,
  revokeSkillPublicShare,
  serializeSkillError,
} from '@/lib/skills/skill-service';

interface SkillPublicShareRouteContext {
  params: Promise<{ brandNamespace: string; skillId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const POST = v1Route(
  '[brandNamespace]/skills/[skillId]/public-share',
  async (
    request: Request,
    { params }: SkillPublicShareRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { skillId } = await params;
    try {
      return Response.json({
        publicShare: await publishSkillPublicShare(authResult.user, skillId),
      });
    } catch (error) {
      const response = serializeSkillError(error);
      if (response) {
        return response;
      }
      throw error;
    }
  },
);

export const DELETE = v1Route(
  '[brandNamespace]/skills/[skillId]/public-share',
  async (
    request: Request,
    { params }: SkillPublicShareRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { skillId } = await params;
    try {
      await revokeSkillPublicShare(authResult.user, skillId);
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = serializeSkillError(error);
      if (response) {
        return response;
      }
      throw error;
    }
  },
);
