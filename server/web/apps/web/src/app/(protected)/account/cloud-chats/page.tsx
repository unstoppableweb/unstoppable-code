import { notFound, redirect } from 'next/navigation';
import type { JSX } from 'react';
import { CloudChatsPage } from '@canopy/ui-app/settings/cloud-chats/CloudChatsPage';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import { readCloudChatsPageData } from '@/lib/model-provider-keys/page-data';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

/**
 * Cloud chats tab: what applies only to cloud chats, your own API keys and
 * the delegation limits. Each section follows its own gate, and the page is
 * not found while both are off, as the rail leaves it out then. The
 * session/PENDING gate and the shared page header live in the account layout.
 */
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
