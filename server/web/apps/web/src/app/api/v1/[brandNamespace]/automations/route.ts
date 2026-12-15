import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  createSharedAutomation,
  listSharedAutomations,
  serializeAutomationError,
} from '@/lib/automations/automation-service';
import { readBoundedAutomationRequestText } from '@/lib/automations/automation-request-limits';

interface AutomationsRouteContext {
  params: Promise<{ brandNamespace: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/automations',
  async (
    request: Request,
    { params }: AutomationsRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    try {
      return Response.json(
        await listSharedAutomations(
          authResult.user,
          new URL(request.url).searchParams,
        ),
      );
    } catch (error) {
      const response = serializeAutomationError(error);
      if (response) {
        return response;
      }
      throw error;
    }
  },
);

export const POST = v1Route(
  '[brandNamespace]/automations',
  async (
    request: Request,
    { params }: AutomationsRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const body = await readBoundedAutomationRequestText(request);
    if (!body.ok) {
      return body.response;
    }

    try {
      return Response.json(
        await createSharedAutomation(authResult.user, body.text, 'standard', {
          keepPluginPins: true,
        }),
        {
          status: 201,
        },
      );
    } catch (error) {
      const response = serializeAutomationError(error);
      if (response) {
        return response;
      }
      throw error;
    }
  },
);
