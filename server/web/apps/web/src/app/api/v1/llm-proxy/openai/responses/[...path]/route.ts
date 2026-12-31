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

function isAllowedResponsesPath(path: readonly string[]): boolean {
  return (
    (path.length === 1 && path[0] === 'responses') ||
    (path.length === 2 && path[0] === 'v1' && path[1] === 'responses')
  );
}

export const POST = v1Route(
  'llm-proxy/openai/responses/[...path]',
  async (
    request: Request,
    context: { params: Promise<{ path: string[] }> },
  ): Promise<Response> =>
    runCorrelatedProxyRoute(async (deliveryMarker): Promise<Response> => {
      const { path } = await context.params;
      if (!isAllowedResponsesPath(path)) {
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
        : await resolveRequestWorkOwner(
            request,
            user,
            'llm-proxy/openai/responses',
          );
      if (workOwner?.status === 'refused') {
        return workOwnerRefusedResponse(workOwner);
      }
      if (workOwner !== null) {
        resolved.billed.workOwner = workOwner;
      } else {
        resolved.billed.resolveWorkOwner = () =>
          resolveRequestWorkOwner(request, user, 'llm-proxy/openai/responses');
      }

      return proxyToGateway({
        deliveryMarker,
        request,
        wireApi: 'responses',
        pathSegments: path,
        source: resolved.billed,
      });
    }),
);
