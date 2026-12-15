import { v1Route } from '@/lib/observability/api-route';
import { handleAiGateways } from '@/lib/model-gateway/gateway-list-handler';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string; gatewayId: string }> },
): Promise<Response> => {
  const { orgId, gatewayId } = await params;
  return handleAiGateways(
    request,
    { kind: 'organization', organizationId: orgId },
    { kind: 'gateway', gatewayId },
  );
};
const name = 'settings/ai-gateways/organization/[orgId]/[gatewayId]';
export const PATCH = v1Route(name, handler);
export const DELETE = v1Route(name, handler);
