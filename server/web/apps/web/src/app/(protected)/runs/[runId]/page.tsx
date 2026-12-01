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

/**
 * Load the run or `notFound()` — kept out of the render path so the returned
 * JSX is never constructed inside a try/catch. A miss or unauthorized read both
 * throw `RunServiceError(404)`, which maps to `notFound()` (never leak
 * existence).
 */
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

/**
 * `/runs/[runId]` — standalone authenticated view of a shared agent run
 * (CAN-396). A teammate who can read an org-scoped run views its structured
 * transcript (thinking / tool use / text), the session plan(s) for
 * plan-vs-reality context, the run diff, and a rollup of cost/token/tool
 * totals, and can download the whole run package as JSON.
 */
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
