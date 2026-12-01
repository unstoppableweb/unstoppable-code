import { v1Route } from '@/lib/observability/api-route';
import { handleGatewayConnect } from '@/lib/model-gateway/connect-handler';
export const POST = v1Route('settings/ai-gateway/connect', (request: Request) =>
  handleGatewayConnect(request, 'personal'),
);
