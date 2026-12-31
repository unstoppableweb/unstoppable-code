import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { JSX } from 'react';
import { ARTIFACTS_PAGE_TITLE } from '@canopy/ui-app/shared-artifacts/page-labels';
import { ARTIFACTS_PAGE_HREF } from '@/components/remote-control/sidebar-nav-actions';
import { WebArtifactsPage } from '@/components/share/artifacts/WebArtifactsPage';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import { isSharedArtifactRenameEnabledFor } from '@/lib/feature-flags/shared-artifact-rename';

export const metadata: Metadata = { title: ARTIFACTS_PAGE_TITLE };

export default async function PortalArtifactsPage(): Promise<JSX.Element> {
  const requestHeaders = await headers();
  const user = await requireProtectedRouteUser({
    requestHeaders,
    currentPath: requestHeaders.get('x-canopy-pathname') ?? ARTIFACTS_PAGE_HREF,
  });
  if (user.isAnonymous) notFound();
  return (
    <WebArtifactsPage
      key={String(user.id)}
      canRename={await isSharedArtifactRenameEnabledFor(user)}
    />
  );
}
