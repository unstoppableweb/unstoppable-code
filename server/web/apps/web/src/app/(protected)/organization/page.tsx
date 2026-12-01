import type { JSX } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { OrganizationListPage } from '@canopy/ui-app/settings/organization/OrganizationListPage';
import { getCurrentSessionUser } from '@/lib/session-user';
import { SettingsRail } from '@/components/settings-nav/SettingsRail';
import { loadSettingsNavModel } from '@/lib/settings-nav/load-settings-nav-model';
import { loadSettingsNavScopes } from '@/lib/settings-nav/load-settings-nav-scopes';

/**
 * `/organization` index. Always renders the shared Organizations list so
 * existing members can create another organization or act on pending
 * invitations without being redirected into a current membership. The list
 * reads memberships and invitations on mount, as it always has.
 */
export default async function TeamIndexPage(): Promise<JSX.Element> {
  const request = new Request('https://canopy.internal/organization', {
    headers: await headers(),
  });
  const authResult = await getCurrentSessionUser(request);
  if (!authResult.ok) {
    notFound();
  }
  // The list has no current organization, so the rail omits that group.
  const [common, scopes] = await Promise.all([
    loadSettingsNavModel(authResult.user),
    loadSettingsNavScopes(),
  ]);
  const settingsNavModel = { ...common, ...scopes };

  return (
    <>
      <SettingsRail
        model={settingsNavModel}
        scopePath="/organization"
        includeDescendants={false}
      />
      <OrganizationListPage
        route={{ scope: 'organizations' }}
        page={{ kind: 'organization.list', data: {} }}
      />
    </>
  );
}
