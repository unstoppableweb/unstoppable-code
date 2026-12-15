import { v1Route } from '@/lib/observability/api-route';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import {
  deleteSharedAutomation,
  getSharedAutomation,
  serializeAutomationError,
  updateSharedAutomation,
} from '@/lib/automations/automation-service';
import { readBoundedAutomationRequestText } from '@/lib/automations/automation-request-limits';
import { automationReaderVersion } from '@/lib/automations/automation-parser';

interface AutomationRouteContext {
  params: Promise<{ brandNamespace: string; automationId: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const GET = v1Route(
  '[brandNamespace]/automations/[automationId]',
  async (
    request: Request,
    { params }: AutomationRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { automationId } = await params;
    try {
      return Response.json(
        await getSharedAutomation(
          authResult.user,
          automationId,
          'standard',
          automationReaderVersion(request),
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

export const PUT = v1Route(
  '[brandNamespace]/automations/[automationId]',
  async (
    request: Request,
    { params }: AutomationRouteContext,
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

    const { automationId } = await params;
    try {
      return Response.json(
        await updateSharedAutomation(
          authResult.user,
          automationId,
          body.text,
          'standard',
          { keepPluginPins: true },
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

export const DELETE = v1Route(
  '[brandNamespace]/automations/[automationId]',
  async (
    request: Request,
    { params }: AutomationRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    const { automationId } = await params;
    try {
      await deleteSharedAutomation(authResult.user, automationId);
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = serializeAutomationError(error);
      if (response) {
        return response;
      }
      throw error;
    }
  },
);
