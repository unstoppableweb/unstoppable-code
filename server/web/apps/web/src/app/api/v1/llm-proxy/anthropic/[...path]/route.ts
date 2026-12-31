import { v1Route } from '@/lib/observability/api-route';
import {
  proxyPathNotFoundResponse,
  proxyToGateway,
  runCorrelatedProxyRoute,
  withGatewayCorrelation,
  workOwnerRefusedResponse,
} from '@/lib/llm-proxy/gateway-forward';
import { resolveBillingSource } from '@/lib/llm-proxy/billing-source';
import {
  requestWorkOwnerNeedsLookup,
  resolveRequestWorkOwner,
} from '@/lib/work-owner/resolve-work-owner';

export const dynamic = 'force-dynamic';

function isAllowedAnthropicPath(path: readonly string[]): boolean {
  return (
    (path.length === 2 && path[0] === 'v1' && path[1] === 'messages') ||
    (path.length === 3 &&
      path[0] === 'v1' &&
      path[1] === 'messages' &&
      path[2] === 'count_tokens')
  );
}

export const POST = v1Route(
  'llm-proxy/anthropic/[...path]',
  async (
    request: Request,
    context: { params: Promise<{ path: string[] }> },
  ): Promise<Response> =>
    runCorrelatedProxyRoute(async (deliveryMarker): Promise<Response> => {
      const { path } = await context.params;
      if (!isAllowedAnthropicPath(path)) {
        return proxyPathNotFoundResponse();
      }
      const resolved = await resolveBillingSource(request, undefined, {
        requiredScope: 'llm-proxy',
      });
      if (resolved instanceof Response) return withGatewayCorrelation(resolved);
      const user = resolved.user;
      const deferWorkOwner = requestWorkOwnerNeedsLookup(user);
      const workOwner = deferWorkOwner
        ? null
        : await resolveRequestWorkOwner(request, user, 'llm-proxy/anthropic');
      if (workOwner?.status === 'refused') {
        return workOwnerRefusedResponse(workOwner);
      }
      if (workOwner !== null) {
        resolved.billed.workOwner = workOwner;
      } else {
        resolved.billed.resolveWorkOwner = () =>
          resolveRequestWorkOwner(request, user, 'llm-proxy/anthropic');
      }

      return proxyToGateway({
        deliveryMarker,
        request,
        wireApi: 'anthropic-messages',
        pathSegments: path,
        source: resolved.billed,
      });
    }),
);
