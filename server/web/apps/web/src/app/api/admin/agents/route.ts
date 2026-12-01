import { adminRoute } from '@/lib/observability/api-route';
import {
  listSharedAgents,
  serializeAgentError,
} from '@/lib/agents/agent-service';
import { isCanopySharedCustomAgentsEnabledForApiUser } from '@/lib/feature-flags/agents';
import { requireAdminResourceApiUser } from '@/lib/admin/resource-route-support';

export const GET = adminRoute(
  'agents',
  async (request: Request): Promise<Response> => {
    const user = await requireAdminResourceApiUser(request);
    if (user instanceof Response) return user;
    if (!(await isCanopySharedCustomAgentsEnabledForApiUser(user))) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }

    try {
      return Response.json(
        await listSharedAgents(
          user,
          new URL(request.url).searchParams,
          'admin',
        ),
      );
    } catch (error) {
      const response = serializeAgentError(error);
      if (response) return response;
      throw error;
    }
  },
);
