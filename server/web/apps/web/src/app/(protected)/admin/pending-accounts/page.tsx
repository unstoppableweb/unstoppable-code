import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { PendingAccountsPanel } from '@/components/admin/pending-accounts-panel';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';

/**
 * Pending accounts tab of the Admin area (CAN-8123). Served only under closed
 * sign-up, where an admin is the other way in besides an invite. The admin
 * layout owns the guard and chrome.
 */
export default function PendingAccountsPage(): JSX.Element {
  if (!isSignUpClosed()) notFound();
  return <PendingAccountsPanel />;
}
