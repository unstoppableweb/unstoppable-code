import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  deleteSharedSkill,
  getSharedSkill,
  serializeSkillError,
  updateSharedSkill,
} from '@/lib/skills/skill-service';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

interface SkillRouteContext {
  params: Promise<{ brandNamespace: string; skillId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/skills/[skillId]',
  async (
    request: Request,
    { params }: SkillRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { skillId } = await params;
    try {
      return Response.json(
        await getSharedSkill(authResult.user, skillId, 'standard', {
          // A desktop that cannot read this package's fields is served the
          // definition-only projection instead of a shape it would misread.
          clientPackageVersion: readPipelinePackageClientVersion(request),
        }),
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

export const PUT = v1Route(
  '[brandNamespace]/skills/[skillId]',
  async (
    request: Request,
    { params }: SkillRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { skillId } = await params;
    try {
      return Response.json(
        await updateSharedSkill(
          authResult.user,
          skillId,
          await request.text(),
          'standard',
          { clientPackageVersion: readPipelinePackageClientVersion(request) },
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

export const DELETE = v1Route(
  '[brandNamespace]/skills/[skillId]',
  async (
    request: Request,
    { params }: SkillRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { skillId } = await params;
    try {
      await deleteSharedSkill(authResult.user, skillId);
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
