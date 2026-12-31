import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import { PlanServiceError } from '@/lib/plans/plan-errors';
import { loadReadableSharedPlanOwner } from '@/lib/plans/plan-service';
import { memoizeStreamAccess } from '@/lib/realtime/revalidate-memo';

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
