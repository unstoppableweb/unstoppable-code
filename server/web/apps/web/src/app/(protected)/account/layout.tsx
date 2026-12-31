import { redirect } from 'next/navigation';
import type { JSX, ReactNode } from 'react';
import { AccountSettingsFrame } from '@canopy/ui-app/settings/account/AccountSettingsFrame';
import { getRequestSession } from '@/lib/account/request-session';
import { loadSettingsNavModel } from '@/lib/settings-nav/load-settings-nav-model';
import { loadSettingsNavScopes } from '@/lib/settings-nav/load-settings-nav-scopes';
import { SettingsRail } from '@/components/settings-nav/SettingsRail';
import { WebGitHubCloudHostProvider } from '@/components/settings-host/WebGitHubCloudHostProvider';
import { WebSlackLinkHostProvider } from '@/components/settings-host/WebSlackLinkHostProvider';

export default async function AccountLayout({
  children,
}: {
  children: ReactNode;
}): Promise<JSX.Element> {
  const session = await getRequestSession();

  if (!session) {
    redirect('/login');
  }

  if (session.user.status === 'PENDING') {
    redirect('/pending');
  }

  const [common, scopes] = await Promise.all([
    loadSettingsNavModel(session.user),
    loadSettingsNavScopes(),
  ]);
  const settingsNavModel = { ...common, ...scopes };

  return (
    <WebGitHubCloudHostProvider>
      <WebSlackLinkHostProvider>
        <AccountSettingsFrame
          before={
            <SettingsRail model={settingsNavModel} scopePath="/account" />
          }
        >
          {children}
        </AccountSettingsFrame>
      </WebSlackLinkHostProvider>
    </WebGitHubCloudHostProvider>
  );
}
