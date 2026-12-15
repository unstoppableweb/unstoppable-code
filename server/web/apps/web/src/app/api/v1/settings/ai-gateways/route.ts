import { v1Route } from '@/lib/observability/api-route';
import { handleAiGateways } from '@/lib/model-gateway/gateway-list-handler';

export const dynamic = 'force-dynamic';
const handler = (request: Request): Promise<Response> =>
  handleAiGateways(request, { kind: 'personal' }, { kind: 'collection' });
const name = 'settings/ai-gateways';
export const GET = v1Route(name, handler);
export const POST = v1Route(name, handler);
