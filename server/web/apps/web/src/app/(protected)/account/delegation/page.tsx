import { redirect } from 'next/navigation';
import { isCloudProviderKeysEnabled } from '@/lib/feature-flags/ai-gateway';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

export default async function AccountDelegationPage(): Promise<never> {
  const user = await loadSettingsNavViewer();
  if (user === null) redirect('/login');
  const [keys, delegation] = await Promise.all([
    isCloudProviderKeysEnabled(user),
    isCloudManagedDelegationEnabledFor(user),
  ]);
  if (!keys && !delegation) redirect('/account');
  redirect(`/account/cloud-chats#${delegation ? 'delegation' : 'api-keys'}`);
}
