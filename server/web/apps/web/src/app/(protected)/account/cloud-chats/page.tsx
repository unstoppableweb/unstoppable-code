import { notFound, redirect } from 'next/navigation';
import type { JSX } from 'react';
import { CloudChatsPage } from '@canopy/ui-app/settings/cloud-chats/CloudChatsPage';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import { readCloudChatsPageData } from '@/lib/model-provider-keys/page-data';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

export default async function AccountCloudChatsPage(): Promise<JSX.Element> {
  const user = await loadSettingsNavViewer();
  if (user === null) redirect('/login');

  const page = await readCloudChatsPageData(
    user.id,
    await isCloudManagedDelegationEnabledFor(user),
  );
  if (page === null) notFound();

  return (
    <CloudChatsPage
      route={{ scope: 'account', page: 'cloud-chats' }}
      page={page}
    />
  );
}
