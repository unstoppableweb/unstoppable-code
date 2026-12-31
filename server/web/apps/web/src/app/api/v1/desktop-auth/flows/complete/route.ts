import { resolveDesktopAuthFlowComplete } from '@/lib/desktop-auth/flow-service';
import { v1Route } from '@/lib/observability/api-route';

export const GET = v1Route(
  'desktop-auth/flows/complete',
  async (request: Request): Promise<Response> =>
    resolveDesktopAuthFlowComplete(request),
);
