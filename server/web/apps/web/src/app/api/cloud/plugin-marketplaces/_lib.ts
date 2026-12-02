import type { CapabilityCallerContext } from '@/lib/capabilities/capability-bundle-producer';
import { resolveCapabilityProducerContext } from '@/lib/capabilities/cloud-chat-capability-request';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export async function resolveMarketplaceRouteContext(
  request: Request,
): Promise<CapabilityCallerContext | Response> {
  if (!(await isCloudPluginMarketplacesEnabled())) {
    return jsonError(404, 'not found');
  }
  const session = await getCurrentSessionUser(request);
  if (!session.ok) return session.response;
  const context = await resolveCapabilityProducerContext(request, session.user);
  if (context instanceof Response) return context;
  if (context === null) {
    return jsonError(401, 'unauthorized');
  }
  return context;
}

export { marketplaceErrorResponse } from '@/lib/plugin-marketplaces/route-handlers';
