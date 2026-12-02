import { redirect } from 'next/navigation';
import type { JSX, ReactNode } from 'react';
import { AccountSettingsFrame } from '@canopy/ui-app/settings/account/AccountSettingsFrame';
import { getRequestSession } from '@/lib/account/request-session';
import { loadSettingsNavModel } from '@/lib/settings-nav/load-settings-nav-model';
import { loadSettingsNavScopes } from '@/lib/settings-nav/load-settings-nav-scopes';
import { SettingsRail } from '@/components/settings-nav/SettingsRail';
import { WebGitHubCloudHostProvider } from '@/components/settings-host/WebGitHubCloudHostProvider';
import { WebSlackLinkHostProvider } from '@/components/settings-host/WebSlackLinkHostProvider';

/**
 * Shared chrome for the account pages: the settings rail and the page header
 * naming the current page, inside the account frame desktop renders too. The
 * `(protected)` layout already gates the session; this mirrors the home
 * page's PENDING guard so unapproved users never reach the account controls,
 * then renders the current page as `children`.
 */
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

  // Billing, Digests and Integrations are flag-gated; resolve them here so
  // each rail row and its page share one source of truth (each page also
  // guards). `digest-list` is the existing archive surface — no new flag key is
  // added. Integrations resolves the server-side Cloud Git helper, never the
  // client flag snapshot, so it matches what the Cloud routes enforce.
  const [common, scopes] = await Promise.all([
    loadSettingsNavModel(session.user),
    loadSettingsNavScopes(),
  ]);
  const settingsNavModel = { ...common, ...scopes };

  // In-place GitHub linking and repository listing, and Sign in with Slack,
  // for Integrations.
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
