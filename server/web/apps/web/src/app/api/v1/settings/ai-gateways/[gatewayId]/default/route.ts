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
    { kind: 'default', gatewayId: (await params).gatewayId },
  );
export const POST = v1Route(
  'settings/ai-gateways/[gatewayId]/default',
  handler,
);
