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
