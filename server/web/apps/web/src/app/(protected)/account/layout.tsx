import { redirect } from 'next/navigation';
import type { JSX, ReactNode } from 'react';
import { AccountSettingsFrame } from '@canopy/ui-app/settings/account/AccountSettingsFrame';
import { getRequestSession } from '@/lib/account/request-session';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { loadSettingsNavModel } from '@/lib/settings-nav/load-settings-nav-model';
import { loadSettingsNavScopes } from '@/lib/settings-nav/load-settings-nav-scopes';
import { SettingsRail } from '@/components/settings-nav/SettingsRail';
import { WebCustomizeSettingsPortProvider } from '@/components/settings-host/WebCustomizeSettingsPortProvider';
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
  // The synced desktop inventory backs Plugins and MCP servers without a
  // live session; resolved with the read route's own gate (CAN-6037).
  const [common, scopes, syncedInventoryAvailable] = await Promise.all([
    loadSettingsNavModel(session.user),
    loadSettingsNavScopes(),
    isRemoteControlEntitledForBrowserUser(session.user),
  ]);
  const settingsNavModel = { ...common, ...scopes };

  // In-place GitHub linking and repository listing, and Sign in with Slack,
  // for Integrations, and the paired desktop's installed items for Plugins
  // and MCP servers.
  return (
    <WebGitHubCloudHostProvider>
      <WebSlackLinkHostProvider>
        <WebCustomizeSettingsPortProvider
          syncedInventoryAvailable={syncedInventoryAvailable}
        >
          <AccountSettingsFrame
            before={
              <SettingsRail model={settingsNavModel} scopePath="/account" />
            }
          >
            {children}
          </AccountSettingsFrame>
        </WebCustomizeSettingsPortProvider>
      </WebSlackLinkHostProvider>
    </WebGitHubCloudHostProvider>
  );
}
