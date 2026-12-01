import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  deleteSharedAgent,
  getSharedAgent,
  serializeAgentError,
  updateSharedAgent,
} from '@/lib/agents/agent-service';
import { isCanopySharedCustomAgentsEnabledForApiUser } from '@/lib/feature-flags/agents';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

interface AgentRouteContext {
  params: Promise<{ brandNamespace: string; agentId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/agents/[agentId]',
  async (
    request: Request,
    { params }: AgentRouteContext,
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

    const { agentId } = await params;
    try {
      return Response.json(
        await getSharedAgent(authResult.user, agentId, 'standard', {
          clientPackageVersion: readPipelinePackageClientVersion(request),
        }),
      );
    } catch (error) {
      const response = serializeAgentError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const PUT = v1Route(
  '[brandNamespace]/agents/[agentId]',
  async (
    request: Request,
    { params }: AgentRouteContext,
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

    const { agentId } = await params;
    try {
      return Response.json(
        await updateSharedAgent(
          authResult.user,
          agentId,
          await request.text(),
          'standard',
          { clientPackageVersion: readPipelinePackageClientVersion(request) },
        ),
      );
    } catch (error) {
      const response = serializeAgentError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const DELETE = v1Route(
  '[brandNamespace]/agents/[agentId]',
  async (
    request: Request,
    { params }: AgentRouteContext,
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

    const { agentId } = await params;
    try {
      await deleteSharedAgent(authResult.user, agentId);
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = serializeAgentError(error);
      if (response) return response;
      throw error;
    }
  },
);
