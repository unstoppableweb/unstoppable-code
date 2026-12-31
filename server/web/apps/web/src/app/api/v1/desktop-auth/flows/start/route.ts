import { resolveDesktopAuthFlowStart } from '@/lib/desktop-auth/flow-service';
import { v1Route } from '@/lib/observability/api-route';

export const GET = v1Route(
  'desktop-auth/flows/start',
  async (request: Request): Promise<Response> =>
    resolveDesktopAuthFlowStart(request),
);
