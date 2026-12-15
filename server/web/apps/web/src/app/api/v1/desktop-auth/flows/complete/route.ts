import { resolveDesktopAuthFlowComplete } from '@/lib/desktop-auth/flow-service';
import { v1Route } from '@/lib/observability/api-route';

// Browser leg of an in-app desktop sign-in (CAN-10018). Thin adapter; the
// binding checks live in the service.
export const GET = v1Route(
  'desktop-auth/flows/complete',
  async (request: Request): Promise<Response> =>
    resolveDesktopAuthFlowComplete(request),
);
