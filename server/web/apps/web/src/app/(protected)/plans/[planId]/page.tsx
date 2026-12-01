import type { JSX } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { SharedPlanDetail } from '@canopy/protocol/plans';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getSharedPlan } from '@/lib/plans/plan-service';
import { PlanServiceError } from '@/lib/plans/plan-errors';
import { SharedPlanView } from './shared-plan-view';

interface SharedPlanPageProps {
  params: Promise<{ planId: string }>;
}

/** Load the plan or `notFound()` — kept out of the render path so the returned
 * JSX is never constructed inside a try/catch. */
async function loadPlanDetail(
  user: CurrentCanopyApiUser,
  planId: string,
): Promise<SharedPlanDetail> {
  try {
    return await getSharedPlan(user, planId);
  } catch (error) {
    if (error instanceof PlanServiceError) {
      notFound();
    }
    throw error;
  }
}

/**
 * `/plans/[planId]` — standalone authenticated view of a shared plan (CAN-393).
 * A teammate who can read a team/org-scoped plan can view it here and author,
 * reply to, and resolve comment threads even when the owner's desktop is
 * offline. Owner visibility is pull-on-open/refresh (live propagation is
 * CAN-394).
 */
export default async function SharedPlanPage({
  params,
}: SharedPlanPageProps): Promise<JSX.Element> {
  const { planId } = await params;
  const user = await getCanopyApiUserForWebSession(await headers());
  if (!user) {
    notFound();
  }

  const detail = await loadPlanDetail(user, planId);
  return (
    <SharedPlanView
      planId={planId}
      initialDetail={detail}
      viewerUserId={user.externalId}
    />
  );
}
