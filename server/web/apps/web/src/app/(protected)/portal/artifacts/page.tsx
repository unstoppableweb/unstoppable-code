import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { JSX } from 'react';
import { ARTIFACTS_PAGE_TITLE } from '@canopy/ui-app/shared-artifacts/page-labels';
import { ARTIFACTS_PAGE_HREF } from '@/components/remote-control/sidebar-nav-actions';
import { WebArtifactsPage } from '@/components/share/artifacts/WebArtifactsPage';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import { isSharedArtifactsEnabledFor } from '@/lib/feature-flags/shared-artifacts';

export const metadata: Metadata = { title: ARTIFACTS_PAGE_TITLE };

/**
 * The Artifacts page (CAN-8227): the signed-in person's shared artifacts and
 * the ones shared with them, read through the browser session's
 * `core.sharedArtifact.list`. It needs no paired desktop, so it applies only
 * the protected-route gate (a layout is not re-run on client navigation) and
 * the `canopy-shared-artifacts` flag the operations route also checks; a
 * guest or a closed flag gets the 404. Hiding the rail row is visibility
 * only.
 *
 * Keyed by account, so another account never reuses the gallery's state or
 * its pending reads.
 */
export default async function PortalArtifactsPage(): Promise<JSX.Element> {
  const requestHeaders = await headers();
  const user = await requireProtectedRouteUser({
    requestHeaders,
    currentPath: requestHeaders.get('x-canopy-pathname') ?? ARTIFACTS_PAGE_HREF,
  });
  if (!(await isSharedArtifactsEnabledFor(user))) notFound();
  return <WebArtifactsPage key={String(user.id)} />;
}
