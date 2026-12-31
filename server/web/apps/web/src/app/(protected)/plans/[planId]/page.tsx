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
