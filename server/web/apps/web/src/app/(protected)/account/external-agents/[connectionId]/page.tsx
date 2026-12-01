import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { JSX } from 'react';
import {
  EXTERNAL_AGENTS_LABEL,
  externalAgentPath,
} from '@canopy/ui-app/external-agents/paths';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import { externalAgentsEnabledForBrowserUser } from '@/lib/external-agents/access';
import { WebExternalAgentPage } from '@/components/external-agents/web-external-agents-page';

export const metadata: Metadata = { title: EXTERNAL_AGENTS_LABEL };

interface ExternalAgentRoutePageProps {
  readonly params: Promise<{ readonly connectionId: string }>;
}

/**
 * One connected agent. Runs the same two gates as the list page. The id is
 * not looked up here: the shared page reads it through the API, which answers
 * not found for anything that is not this person's connection.
 */
export default async function ExternalAgentRoutePage({
  params,
}: ExternalAgentRoutePageProps): Promise<JSX.Element> {
  const [{ connectionId }, requestHeaders] = await Promise.all([
    params,
    headers(),
  ]);
  const user = await requireProtectedRouteUser({
    requestHeaders,
    currentPath:
      requestHeaders.get('x-canopy-pathname') ??
      externalAgentPath(connectionId),
  });
  if (!(await externalAgentsEnabledForBrowserUser(user))) notFound();
  return <WebExternalAgentPage connectionId={connectionId} />;
}
