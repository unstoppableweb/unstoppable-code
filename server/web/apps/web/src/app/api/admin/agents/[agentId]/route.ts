import { adminRoute } from '@/lib/observability/api-route';
import {
  deleteSharedAgent,
  getSharedAgent,
  serializeAgentError,
  updateSharedAgent,
} from '@/lib/agents/agent-service';
import { isCanopySharedCustomAgentsEnabledForApiUser } from '@/lib/feature-flags/agents';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';

interface RouteContext {
  params: Promise<{ agentId: string }>;
}

async function requireEnabledAdmin(
  request: Request,
): Promise<CurrentCanopyApiUser | Response> {
  const user = await requireAdminResourceApiUser(request);
  if (user instanceof Response) return user;
  if (!(await isCanopySharedCustomAgentsEnabledForApiUser(user))) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  return user;
}

export const GET = adminRoute(
  'agents/[agentId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireEnabledAdmin(request);
    if (user instanceof Response) return user;
    const { agentId } = await context.params;

    try {
      return Response.json(await getSharedAgent(user, agentId, 'admin'));
    } catch (error) {
      const response = serializeAgentError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const PUT = adminRoute(
  'agents/[agentId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireEnabledAdmin(request);
    if (user instanceof Response) return user;
    const { agentId } = await context.params;

    try {
      return Response.json(
        await updateSharedAgent(user, agentId, await request.text(), 'admin'),
      );
    } catch (error) {
      const response = serializeAgentError(error);
      if (response) return response;
      throw error;
    }
  },
);

export const DELETE = adminRoute(
  'agents/[agentId]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const user = await requireEnabledAdmin(request);
    if (user instanceof Response) return user;
    const { agentId } = await context.params;

    try {
      await deleteSharedAgent(user, agentId, 'admin');
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = serializeAgentError(error);
      if (response) return response;
      throw error;
    }
  },
);
