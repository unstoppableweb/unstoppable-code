import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { PendingAccountsPanel } from '@/components/admin/pending-accounts-panel';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';

export default function PendingAccountsPage(): JSX.Element {
  if (!isSignUpClosed()) notFound();
  return <PendingAccountsPanel />;
}
