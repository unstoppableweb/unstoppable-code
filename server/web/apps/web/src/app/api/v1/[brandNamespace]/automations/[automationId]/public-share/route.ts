import { requireBrandForRoute } from '@/lib/brand';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import {
  publishAutomationPublicShare,
  revokeAutomationPublicShare,
  serializeAutomationError,
} from '@/lib/automations/automation-service';
import { v1Route } from '@/lib/observability/api-route';

interface Context {
  params: Promise<{ brandNamespace: string; automationId: string }>;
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
    const response = serializeAutomationError(error);
    if (response) return response;
    throw error;
  }
}

export const POST = v1Route(
  '[brandNamespace]/automations/[automationId]/public-share',
  async (request: Request, context: Context): Promise<Response> =>
    authorized(request, context, async (user): Promise<Response> => {
      const { automationId } = await context.params;
      const ifMatch = request.headers.get('If-Match');
      const expectedContentHash = ifMatch?.match(/^"([a-f0-9]{64})"$/)?.[1];
      if (ifMatch !== null && expectedContentHash === undefined) {
        return Response.json(
          { error: 'Invalid reviewed content hash' },
          { status: 400 },
        );
      }
      return Response.json({
        publicShare: await publishAutomationPublicShare(
          user,
          automationId,
          'standard',
          expectedContentHash,
        ),
      });
    }),
);

export const DELETE = v1Route(
  '[brandNamespace]/automations/[automationId]/public-share',
  async (request: Request, context: Context): Promise<Response> =>
    authorized(request, context, async (user): Promise<Response> => {
      const { automationId } = await context.params;
      await revokeAutomationPublicShare(user, automationId);
      return new Response(null, { status: 204 });
    }),
);
