import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AppearancePage } from '@canopy/ui-app/settings/appearance/AppearancePage';
import { auth } from '@/lib/auth';

/**
 * Appearance tab: how chats look, saved on the account. The session/PENDING
 * gate and the page header live in the account layout, and the shared page
 * loads the saved level client side.
 */
export default async function AccountAppearancePage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  // `account.appearance` page data is empty; the page takes no props.
  return <AppearancePage />;
}
