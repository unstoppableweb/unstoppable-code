import { v1Route } from '@/lib/observability/api-route';
import { handleAiGateways } from '@/lib/model-gateway/gateway-list-handler';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ gatewayId: string }> },
): Promise<Response> =>
  handleAiGateways(
    request,
    { kind: 'personal' },
    { kind: 'gateway', gatewayId: (await params).gatewayId },
  );
const name = 'settings/ai-gateways/[gatewayId]';
export const PATCH = v1Route(name, handler);
export const DELETE = v1Route(name, handler);
