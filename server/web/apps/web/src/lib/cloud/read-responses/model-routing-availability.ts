import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';
import { getSpendableBalance } from '@/lib/billing/ledger-service';
import { hasAnyFundedOrgPool } from '@/lib/llm-proxy/billing-source';
import { getCurrentSessionUser } from '@/lib/session-user';

export type CloudModelRoutingAvailabilityState =
  | 'available'
  | 'no-credits'
  | 'hidden';

export async function respondModelRoutingAvailability(
  request: Request,
): Promise<Response> {
  const state = await loadModelRoutingAvailability(request);
  return state instanceof Response ? state : Response.json({ state });
}

export async function loadModelRoutingAvailability(
  request: Request,
): Promise<CloudModelRoutingAvailabilityState | Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await isModelRoutingEnabledForBrowserUser(auth.user))) return 'hidden';
  const [wallet, orgFunded] = await Promise.all([
    getSpendableBalance({ userId: auth.user.id }),
    hasAnyFundedOrgPool(auth.user.id),
  ]);
  return wallet <= 0 && !orgFunded ? 'no-credits' : 'available';
}
