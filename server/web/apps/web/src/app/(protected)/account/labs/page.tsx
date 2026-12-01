import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { JSX } from 'react';
import { LabsPage } from '@canopy/ui-app/settings/labs/LabsPage';
import { auth } from '@/lib/auth';
import { listsAccountLabs } from '@/lib/experiments/account-labs';

/**
 * Labs tab: switches for features still being tried. The rail lists it only
 * while Labs lists an experiment for this user; this page re-checks the same
 * server answer for direct navigation. The session/PENDING gate and the
 * page header live in the account layout, and the shared page loads its
 * switches client side.
 */
export default async function AccountLabsPage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  if (!(await listsAccountLabs(session.user))) {
    notFound();
  }

  // `account.labs` page data is empty; the page takes no props.
  return <LabsPage />;
}
