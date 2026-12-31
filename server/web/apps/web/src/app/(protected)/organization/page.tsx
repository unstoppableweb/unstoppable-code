import type { JSX } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { OrganizationListPage } from '@canopy/ui-app/settings/organization/OrganizationListPage';
import { getCurrentSessionUser } from '@/lib/session-user';
import { SettingsRail } from '@/components/settings-nav/SettingsRail';
import { loadSettingsNavModel } from '@/lib/settings-nav/load-settings-nav-model';
import { loadSettingsNavScopes } from '@/lib/settings-nav/load-settings-nav-scopes';

export default async function TeamIndexPage(): Promise<JSX.Element> {
  const request = new Request('https://canopy.internal/organization', {
    headers: await headers(),
  });
  const authResult = await getCurrentSessionUser(request);
  if (!authResult.ok) {
    notFound();
  }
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
