import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { JSX } from 'react';
import { LedgerMirrorSearchRequestSchema } from '@canopy/protocol/ledger-sync';
import { LEDGER_FEED_TITLE } from '@canopy/ui-app/ledger/page-labels';
import { FEED_PAGE_HREF, FEED_RUN_PARAM } from '@/components/ledger/feed-paths';
import { WebFeedPage } from '@/components/ledger/WebFeedPage';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import { isLedgerEnabledForBrowserUser } from '@/lib/feature-flags/ledger';

export const metadata: Metadata = { title: LEDGER_FEED_TITLE };

/**
 * The Feed (CAN-4545): the signed-in person's Agent Ledger entries from every
 * device, and their teammates', read from the mirror. It needs no paired
 * desktop or organization project, so it applies only the protected-route
 * gate (a layout is not re-run on client navigation) and the Ledger flag the
 * read routes also check. Hiding the rail row is visibility only.
 *
 * The page is keyed by account, so a different account never reuses the
 * Feed's state or its pending reads. `?run=` narrows it to one workflow
 * run's entries (CAN-6422); a run ID the mirror can't take shows them all.
 */
export default async function PortalFeedPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const requestHeaders = await headers();
  const user = await requireProtectedRouteUser({
    requestHeaders,
    currentPath: requestHeaders.get('x-canopy-pathname') ?? FEED_PAGE_HREF,
  });
  if (!(await isLedgerEnabledForBrowserUser(user))) notFound();
  const run = (await searchParams)?.[FEED_RUN_PARAM];
  const filter = LedgerMirrorSearchRequestSchema.pick({
    pipelineExecutionId: true,
  }).safeParse({ pipelineExecutionId: run });
  const pipelineExecutionId = filter.success
    ? filter.data.pipelineExecutionId
    : undefined;
  return pipelineExecutionId === undefined ? (
    <WebFeedPage key={String(user.id)} />
  ) : (
    <WebFeedPage
      key={`${String(user.id)}:${pipelineExecutionId}`}
      pipelineExecutionId={pipelineExecutionId}
    />
  );
}
