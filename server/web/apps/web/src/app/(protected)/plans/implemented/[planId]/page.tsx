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
