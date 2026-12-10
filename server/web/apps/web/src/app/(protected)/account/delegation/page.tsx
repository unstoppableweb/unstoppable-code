import { redirect } from 'next/navigation';
import { isCloudProviderKeysEnabled } from '@/lib/feature-flags/ai-gateway';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

/**
 * Delegation is a section of Cloud chats (CAN-7571's limits): old links,
 * App Advisor and the settings.open action land there, at Delegation while
 * it shows. While Cloud chats has nothing to show, they land on the account
 * page. The account layout keeps the session gate.
 */
export default async function AccountDelegationPage(): Promise<never> {
  const user = await loadSettingsNavViewer();
  if (user === null) redirect('/login');
  // The flags alone decide, as they decide which sections Cloud chats shows,
  // so an old link never waits on (or fails with) the key store.
  const [keys, delegation] = await Promise.all([
    isCloudProviderKeysEnabled(user),
    isCloudManagedDelegationEnabledFor(user),
  ]);
  if (!keys && !delegation) redirect('/account');
  redirect(`/account/cloud-chats#${delegation ? 'delegation' : 'api-keys'}`);
}
