import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { JSX } from 'react';
import {
  EXTERNAL_AGENTS_LABEL,
  EXTERNAL_AGENTS_PATH,
} from '@canopy/ui-app/external-agents/paths';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import { externalAgentsEnabledForBrowserUser } from '@/lib/external-agents/access';
import { WebExternalAgentsPage } from '@/components/external-agents/web-external-agents-page';

export const metadata: Metadata = { title: EXTERNAL_AGENTS_LABEL };

/**
 * The agents a person connected to the hosted MCP servers. A layout is not
 * re-run on client navigation, so the page runs the protected-route gate
 * itself, then the feature gate the API routes also check. These guards are
 * the authority; hiding the menu row and rail item is visibility only.
 */
export default async function ExternalAgentsRoutePage(): Promise<JSX.Element> {
  const requestHeaders = await headers();
  const user = await requireProtectedRouteUser({
    requestHeaders,
    currentPath:
      requestHeaders.get('x-canopy-pathname') ?? EXTERNAL_AGENTS_PATH,
  });
  if (!(await externalAgentsEnabledForBrowserUser(user))) notFound();
  return <WebExternalAgentsPage />;
}
