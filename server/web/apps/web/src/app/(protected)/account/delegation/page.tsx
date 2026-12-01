import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { JSX } from 'react';
import { DelegationPage } from '@canopy/ui-app/settings/delegation/DelegationPage';
import { auth } from '@/lib/auth';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';

/**
 * Delegation tab: the owner's limits for delegates in their cloud chats
 * (CAN-7571). The rail lists it only while cloud managed delegation is on
 * for this user; this page re-checks the same answer for direct navigation.
 * The session/PENDING gate and the page header live in the account layout,
 * and the shared page loads the saved limits client side.
 */
export default async function AccountDelegationPage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  if (!(await isCloudManagedDelegationEnabledFor(session.user))) {
    notFound();
  }

  // `account.delegation` page data is empty; the page takes no props.
  return <DelegationPage />;
}
