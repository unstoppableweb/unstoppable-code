import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';
import { getSpendableBalance } from '@/lib/billing/ledger-service';
import { hasAnyFundedOrgPool } from '@/lib/llm-proxy/billing-source';
import { getCurrentSessionUser } from '@/lib/session-user';

export type CloudModelRoutingAvailabilityState =
  | 'available'
  | 'no-credits'
  | 'hidden';

/**
 * `GET /api/cloud/model-routing-availability`: browser-safe Auto
 * availability; shared with the web core's `chat.defaults` config. Routing
 * remains server/desktop owned; this exposes only the rollout and
 * Jev-funding gates needed to decide whether the shared picker row is useful.
 */
export async function respondModelRoutingAvailability(
  request: Request,
): Promise<Response> {
  const state = await loadModelRoutingAvailability(request);
  return state instanceof Response ? state : Response.json({ state });
}

/** The state `respondModelRoutingAvailability` serves, or its error response. */
export async function loadModelRoutingAvailability(
  request: Request,
): Promise<CloudModelRoutingAvailabilityState | Response> {
  const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
  if (!auth.ok) return auth.response;
  if (!(await isModelRoutingEnabledForBrowserUser(auth.user))) return 'hidden';
  const [wallet, orgFunded] = await Promise.all([
    getSpendableBalance({ userId: auth.user.id }),
    hasAnyFundedOrgPool(auth.user.id),
  ]);
  return wallet <= 0 && !orgFunded ? 'no-credits' : 'available';
}
