import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import { PlanServiceError } from '@/lib/plans/plan-errors';
import { loadReadableSharedPlanOwner } from '@/lib/plans/plan-service';
import { memoizeStreamAccess } from '@/lib/realtime/revalidate-memo';

/**
 * Rechecks that a plan stream's subscriber can still read the plan
 * (CAN-9502), at the organization feed's cadence. Read access rides on the
 * org and team ids loaded with the user at connect, so each check loads the
 * user again before it reads the plan. A member removed from the plan's team
 * or organization, an ended or changed session, a deleted plan, or a plan
 * moved to another owner ends the stream.
 *
 * Follows the `revalidate` contract in `sse-core.ts`: `false` only for a
 * definitive refusal; any other failure rejects, which withholds that delivery
 * without closing the stream.
 */
export function createPlanStreamAccessRevalidator(
  planId: string,
  connected: { readonly userId: number; readonly scope: unknown },
  reauthenticate: () => Promise<CurrentCanopyApiUser | null>,
  accessMode: ResourceAccessMode = 'standard',
  nowMs?: () => number,
): () => Promise<boolean> {
  const scope = JSON.stringify(connected.scope);
  return memoizeStreamAccess(async () => {
    const user = await reauthenticate();
    if (user?.id !== connected.userId) return false;
    try {
      const plan = await loadReadableSharedPlanOwner(user, planId, accessMode);
      return JSON.stringify(feedScopeFromOwner(plan)) === scope;
    } catch (error) {
      if (error instanceof PlanServiceError && error.status === 404)
        return false;
      throw error;
    }
  }, nowMs);
}
