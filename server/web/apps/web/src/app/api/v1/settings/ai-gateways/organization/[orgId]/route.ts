import { v1Route } from '@/lib/observability/api-route';
import { handleAiGateways } from '@/lib/model-gateway/gateway-list-handler';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> =>
  handleAiGateways(
    request,
    { kind: 'organization', organizationId: (await params).orgId },
    { kind: 'collection' },
  );
const name = 'settings/ai-gateways/organization/[orgId]';
export const GET = v1Route(name, handler);
export const POST = v1Route(name, handler);
