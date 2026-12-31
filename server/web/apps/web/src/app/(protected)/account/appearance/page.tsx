import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AppearancePage } from '@canopy/ui-app/settings/appearance/AppearancePage';
import { auth } from '@/lib/auth';

export default async function AccountAppearancePage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  return <AppearancePage />;
}
