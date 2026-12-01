import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  createSharedAgent,
  listSharedAgents,
  serializeAgentError,
} from '@/lib/agents/agent-service';
import { isCanopySharedCustomAgentsEnabledForApiUser } from '@/lib/feature-flags/agents';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

interface AgentsRouteContext {
  params: Promise<{ brandNamespace: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/agents',
  async (
    request: Request,
    { params }: AgentsRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }
    if (!(await isCanopySharedCustomAgentsEnabledForApiUser(authResult.user))) {
      return jsonError(403, 'Shared custom agents are disabled.');
    }

    try {
      return Response.json(
        await listSharedAgents(
          authResult.user,
          new URL(request.url).searchParams,
        ),
      );
    } catch (error) {
      const response = serializeAgentError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const POST = v1Route(
  '[brandNamespace]/agents',
  async (
    request: Request,
    { params }: AgentsRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }
    if (!(await isCanopySharedCustomAgentsEnabledForApiUser(authResult.user))) {
      return jsonError(403, 'Shared custom agents are disabled.');
    }

    try {
      return Response.json(
        await createSharedAgent(authResult.user, await request.text(), {
          clientPackageVersion: readPipelinePackageClientVersion(request),
        }),
        { status: 201 },
      );
    } catch (error) {
      const response = serializeAgentError(error);
      if (response) return response;
      throw error;
    }
  },
);
