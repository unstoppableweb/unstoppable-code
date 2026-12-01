import type { JSX } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { ApprovedPlanDetail } from '@canopy/protocol/plans';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getApprovedPlanForViewer } from '@/lib/plans/plan-service';
import { PlanServiceError } from '@/lib/plans/plan-errors';
import { ApprovedPlanView } from './approved-plan-view';

interface ApprovedPlanPageProps {
  params: Promise<{ planId: string }>;
}

/** Load the approved plan or `notFound()` — kept out of the render path so the
 * returned JSX is never constructed inside a try/catch. */
async function loadApprovedPlanDetail(
  user: CurrentCanopyApiUser,
  planId: string,
): Promise<ApprovedPlanDetail> {
  try {
    return await getApprovedPlanForViewer(user, planId);
  } catch (error) {
    if (error instanceof PlanServiceError) {
      notFound();
    }
    throw error;
  }
}

/**
 * `/plans/implemented/[planId]` — read-only view of an approved (telemetry)
 * plan, linked from the `plan_approved` feed card and the member profile's
 * "Implemented plans" section. The plan body is decrypted server-side; a viewer
 * who cannot read the plan's owner scope gets a 404 (no existence leak).
 */
export default async function ApprovedPlanPage({
  params,
}: ApprovedPlanPageProps): Promise<JSX.Element> {
  const { planId } = await params;
  const user = await getCanopyApiUserForWebSession(await headers());
  if (!user) {
    notFound();
  }

  const detail = await loadApprovedPlanDetail(user, planId);
  return <ApprovedPlanView detail={detail} />;
}
