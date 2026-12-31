import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { JSX } from 'react';
import {
  EXTERNAL_AGENTS_LABEL,
  EXTERNAL_AGENTS_PATH,
} from '@canopy/ui-app/external-agents/paths';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import { WebExternalAgentsPage } from '@/components/external-agents/web-external-agents-page';

export const metadata: Metadata = { title: EXTERNAL_AGENTS_LABEL };

export default async function ExternalAgentsRoutePage(): Promise<JSX.Element> {
  const requestHeaders = await headers();
  await requireProtectedRouteUser({
    requestHeaders,
    currentPath:
      requestHeaders.get('x-canopy-pathname') ?? EXTERNAL_AGENTS_PATH,
  });
  return <WebExternalAgentsPage />;
}
