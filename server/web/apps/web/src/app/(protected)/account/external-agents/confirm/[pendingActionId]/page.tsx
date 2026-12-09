import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { JSX } from 'react';
import {
  EXTERNAL_AGENTS_LABEL,
  externalAgentConfirmationPath,
} from '@canopy/ui-app/external-agents/paths';
import { WebExternalAgentConfirmationPage } from '@/components/external-agents/web-external-agents-page';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';

export const metadata: Metadata = { title: EXTERNAL_AGENTS_LABEL };

interface ExternalAgentConfirmationRoutePageProps {
  readonly params: Promise<{ readonly pendingActionId: string }>;
}

/**
 * One action waiting for this person. The shared page reads the action through
 * the browser client, which answers not found for another account's request.
 */
export default async function ExternalAgentConfirmationRoutePage({
  params,
}: ExternalAgentConfirmationRoutePageProps): Promise<JSX.Element> {
  const [{ pendingActionId }, requestHeaders] = await Promise.all([
    params,
    headers(),
  ]);
  await requireProtectedRouteUser({
    requestHeaders,
    currentPath:
      requestHeaders.get('x-canopy-pathname') ??
      externalAgentConfirmationPath(pendingActionId),
  });
  return <WebExternalAgentConfirmationPage pendingActionId={pendingActionId} />;
}
