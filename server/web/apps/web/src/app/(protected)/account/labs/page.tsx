import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { JSX } from 'react';
import { LabsPage } from '@canopy/ui-app/settings/labs/LabsPage';
import { auth } from '@/lib/auth';
import { listsAccountLabs } from '@/lib/experiments/account-labs';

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

  return <LabsPage />;
}
