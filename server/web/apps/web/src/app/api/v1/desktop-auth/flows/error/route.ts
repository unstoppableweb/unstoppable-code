import { resolveDesktopAuthFlowError } from '@/lib/desktop-auth/flow-service';
import { v1Route } from '@/lib/observability/api-route';

export const GET = v1Route(
  'desktop-auth/flows/error',
  async (request: Request): Promise<Response> =>
    resolveDesktopAuthFlowError(request),
);
