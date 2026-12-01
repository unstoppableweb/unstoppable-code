import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX, ReactNode } from 'react';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';
import { getFreshSessionUser } from '@/lib/account/auth-gate-service';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { AdminNav } from '@/components/admin/admin-nav';
import { SettingsRail } from '@/components/settings-nav/SettingsRail';
import { loadSettingsNavModel } from '@/lib/settings-nav/load-settings-nav-model';
import { loadSettingsNavScopes } from '@/lib/settings-nav/load-settings-nav-scopes';

/**
 * Shared chrome and navigation guard for the Admin area. The `(protected)`
 * layout continues to own login, 2FA, and PENDING handling; this layout adds
 * defense-in-depth for the Admin surface: only an ACTIVE ADMIN may view these
 * pages. Service accounts never reach here — `getFreshSessionUser` returns
 * null for them. Server APIs remain the authoritative security boundary.
 */
export default async function AdminLayout({
  children,
}: {
  children: ReactNode;
}): Promise<JSX.Element> {
  const user = await getFreshSessionUser(await headers());

  if (!user || user.status !== 'ACTIVE' || user.role !== 'ADMIN') {
    redirect(CHAT_PAGE);
  }

  // Published only after the ADMIN guard above has passed.
  const [common, scopes] = await Promise.all([
    loadSettingsNavModel(user),
    loadSettingsNavScopes(),
  ]);
  const settingsNavModel = { ...common, ...scopes };

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-8 sm:px-6 lg:px-8">
      <SettingsRail model={settingsNavModel} scopePath="/admin" />
      <PageHeader title="Admin" inset="none" />
      <AdminNav />
      {children}
    </main>
  );
}
