import type { JSX } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { SharedRunDetail } from '@canopy/protocol/runs';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getSharedRunForViewer } from '@/lib/runs/run-service';
import { RunServiceError } from '@/lib/runs/run-errors';
import { SharedRunView } from './shared-run-view';

interface SharedRunPageProps {
  params: Promise<{ runId: string }>;
}

async function loadRunDetail(
  user: CurrentCanopyApiUser,
  runId: string,
): Promise<SharedRunDetail> {
  try {
    return await getSharedRunForViewer(user, runId);
  } catch (error) {
    if (error instanceof RunServiceError) {
      notFound();
    }
    throw error;
  }
}

export default async function SharedRunPage({
  params,
}: SharedRunPageProps): Promise<JSX.Element> {
  const { runId } = await params;
  const user = await getCanopyApiUserForWebSession(await headers());
  if (!user) {
    notFound();
  }

  const detail = await loadRunDetail(user, runId);
  return <SharedRunView initialDetail={detail} />;
}
