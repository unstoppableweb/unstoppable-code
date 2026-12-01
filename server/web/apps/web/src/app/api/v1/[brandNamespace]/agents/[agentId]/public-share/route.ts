import { requireBrandForRoute } from '@/lib/brand';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import {
  publishAgentPublicShare,
  revokeAgentPublicShare,
  serializeAgentError,
} from '@/lib/agents/agent-service';
import { isCanopySharedCustomAgentsEnabledForApiUser } from '@/lib/feature-flags/agents';
import { v1Route } from '@/lib/observability/api-route';

interface Context {
  params: Promise<{ brandNamespace: string; agentId: string }>;
}

async function authorized(
  request: Request,
  context: Context,
  action: (user: CurrentCanopyApiUser) => Promise<Response>,
): Promise<Response> {
  const brand = await requireBrandForRoute(request, context.params);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok)
    return Response.json({ error: auth.error }, { status: auth.status });
  try {
    return await action(auth.user);
  } catch (error) {
    const response = serializeAgentError(error);
    if (response) return response;
    throw error;
  }
}

export const POST = v1Route(
  '[brandNamespace]/agents/[agentId]/public-share',
  async (request: Request, context: Context) =>
    authorized(request, context, async (user) => {
      if (!(await isCanopySharedCustomAgentsEnabledForApiUser(user))) {
        return Response.json(
          { error: 'Shared custom agents are disabled.' },
          { status: 403 },
        );
      }
      const { agentId } = await context.params;
      return Response.json({
        publicShare: await publishAgentPublicShare(user, agentId),
      });
    }),
);

export const DELETE = v1Route(
  '[brandNamespace]/agents/[agentId]/public-share',
  async (request: Request, context: Context) =>
    authorized(request, context, async (user) => {
      const { agentId } = await context.params;
      await revokeAgentPublicShare(user, agentId);
      return new Response(null, { status: 204 });
    }),
);
