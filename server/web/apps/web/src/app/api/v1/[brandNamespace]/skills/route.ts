import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  createSharedSkill,
  listSharedSkills,
  serializeSkillError,
} from '@/lib/skills/skill-service';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

interface SkillsRouteContext {
  params: Promise<{ brandNamespace: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/skills',
  async (
    request: Request,
    { params }: SkillsRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    try {
      return Response.json(
        await listSharedSkills(
          authResult.user,
          new URL(request.url).searchParams,
        ),
      );
    } catch (error) {
      const response = serializeSkillError(error);
      if (response) {
        return response;
      }
      throw error;
    }
  },
);

export const POST = v1Route(
  '[brandNamespace]/skills',
  async (
    request: Request,
    { params }: SkillsRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    try {
      return Response.json(
        await createSharedSkill(authResult.user, await request.text(), {
          clientPackageVersion: readPipelinePackageClientVersion(request),
        }),
        {
          status: 201,
        },
      );
    } catch (error) {
      const response = serializeSkillError(error);
      if (response) {
        return response;
      }
      throw error;
    }
  },
);
