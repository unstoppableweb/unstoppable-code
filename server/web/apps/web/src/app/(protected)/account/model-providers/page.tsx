import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AccountModelProvidersPage as SharedAccountModelProvidersPage } from '@canopy/ui-app/settings/model-providers/AccountModelProvidersPage';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';
import { readModelProvidersPageData } from '@/lib/model-provider-keys/page-data';
import { isCloudProviderKeysEnabled } from '@/lib/feature-flags/ai-gateway';

/**
 * Model providers tab: the person's own Claude and ChatGPT API keys for cloud
 * chats. Shown only with the `providerApiKeys` capability (the server-only
 * provider-keys flag), so a direct URL while it is off goes back to the
 * account tab, as AI gateway does. The key service re-checks the flag on
 * every read. The session/PENDING gate and the shared page header live in the
 * account layout.
 */
export default async function AccountModelProvidersPage(): Promise<JSX.Element> {
  const user = await loadSettingsNavViewer();
  if (user === null) redirect('/login');
  if (!(await isCloudProviderKeysEnabled(user))) redirect('/account');

  const page = await readModelProvidersPageData(user.id);
  if (page === null) redirect('/account');

  return (
    <SharedAccountModelProvidersPage
      route={{ scope: 'account', page: 'model-providers' }}
      page={page}
    />
  );
}
