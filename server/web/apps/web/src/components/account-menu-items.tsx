'use client';

import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import { useState, type JSX, type ReactNode } from 'react';
import {
  ActionMenuRowStyle,
  MenuDivider,
  MenuItem,
  MenuLinkItem,
  MenuItemIcon,
  MenuLabel,
} from '@canopy/ui-shared/components';
import { CompactToggleIndicator } from '@canopy/ui-shared/primitives/ToggleSwitch';
import {
  LogoutIcon,
  LoginIcon,
  PersonIcon,
  GlobeIcon,
  DownloadIcon,
  CustomizeIcon,
  ShieldIcon,
  MoonIcon,
  PrivacyIcon,
  SunIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { useTheme } from 'next-themes';
import { useRouter } from 'next/navigation';
import { conversationV2AccountLifecycle } from '@/lib/cloud-client/conversation-v2-account-lifecycle';
import { clearRepositoryCreateDraft } from '@/components/chat/cloud-repository-create-draft';
import {
  ACCOUNT_PUBLIC_PROFILE_PATH,
  AUTH_NAV_ROUTES,
  CHAT_PAGE,
} from '@/lib/account-api-contracts';
import { PUBLIC_SHARE_DIRECTORY_PATH } from '@/lib/public-share-paths';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';
import { useHasMounted } from '@/hooks/use-has-mounted';
import { signOutLocally } from '@/lib/web-signin/sign-out';
import { useCookieConsent } from '@/components/cookie-consent-provider';
import { AccountMenuExternalAgentsItem } from '@canopy/ui-app/external-agents/AccountMenuExternalAgentsItem';
import { useExternalAgentsNavEnabled } from '@/components/external-agents/external-agents-nav';

/**
 * Where a guest goes to become a real account (REG-2784).
 *
 * A plain navigation, and deliberately NOT a sign-out first: better-auth's
 * anonymous plugin merges the guest into whatever account the visitor signs
 * into (`auth.ts` `onLinkAccount` -> `handleAnonymousAccountLink`), and that
 * merge can only fire while the guest's session cookie is still present.
 * Routing this through `handleSignOut` would destroy the session first and
 * silently strand every chat the guest had just created.
 *
 * A real anchor for the same reason the guest gate uses one: this is a
 * navigation, so it keeps middle-click, cmd/ctrl-click, and the status-bar URL
 * preview. It is also a full page load, which tears the shell down rather than
 * letting AppShell's guest guard observe `/login` mid-transition.
 */
export const GUEST_SIGN_IN_HREF = `${AUTH_NAV_ROUTES.login}?${new URLSearchParams(
  {
    [CALLBACK_URL_PARAM]: CHAT_PAGE,
  },
).toString()}`;

export interface AccountMenuUser {
  name: string;
  email: string;
  image?: string | null;
  role: string;
  status: string;
  accountKey?: string;
  authGeneration?: string;
}

export interface AccountMenuItemsProps {
  user: AccountMenuUser;
  /**
   * Whether the signed-in principal is a browser guest (REG-2784). Passed
   * explicitly rather than read off `user`, whose type is shared with the rail's
   * account row and deliberately carries only what that chrome renders.
   */
  isGuest?: boolean;
  /** Close the host popover. Nav rows call it; the theme switch never does. */
  onNavigate: () => void;
}

/**
 * The account menu's item list, rendered by the sidebar-footer menu that is now
 * the signed-in app's only account surface. It was extracted when the site
 * `TopNav` dropdown still existed alongside it; that dropdown (and
 * `AccountDropdown`) is gone, but the extraction stands because the rail and
 * the mobile fallback header both render this list.
 *
 * ONE implementation on purpose: two account menus that can drift is how a
 * destination silently disappears from one surface. Every behavior the old
 * dropdown had is preserved here rather than re-derived — the guest branch,
 * the theme switch that deliberately leaves the menu open, and the 2FA-cookie
 * DELETE that must precede `authClient.signOut()`.
 */
export function AccountMenuItems({
  user,
  isGuest = false,
  onNavigate,
}: AccountMenuItemsProps): JSX.Element {
  const router = useRouter();
  const { resolvedTheme, setTheme } = useTheme();
  const { openPreferences } = useCookieConsent();
  const externalAgentsEnabled = useExternalAgentsNavEnabled();
  const mounted = useHasMounted();
  const [signOutPending, setSignOutPending] = useState(false);
  // Use `resolvedTheme` (not `theme`) so a `system` preference that resolves to
  // dark renders the switch as on; toggling then sets an explicit light/dark.
  const isDark = mounted && resolvedTheme === 'dark';

  const go = (href: string): void => {
    onNavigate();
    router.push(href);
  };

  const handleSignOut = async (): Promise<void> => {
    if (signOutPending) return;
    setSignOutPending(true);
    if (user.accountKey !== undefined && user.authGeneration !== undefined) {
      try {
        await conversationV2AccountLifecycle.revoke(
          user.accountKey,
          user.authGeneration,
        );
      } catch {}
    }
    // Sign-out always ends signed out here, even when the server is slow to
    // confirm (CAN-6370), so this account's repository create draft, and the
    // pending create claim in it, go with the session (REG-3021).
    await signOutLocally((href) => router.push(href));
    if (user.accountKey !== undefined)
      clearRepositoryCreateDraft(user.accountKey);
    onNavigate();
  };

  // The quiet rows every action menu shares (the worktree menu's); the host
  // may already provide them, and nesting is harmless.
  return (
    <ActionMenuRowStyle>
      {/*
        Every row in this block leaves `/chat`, and a guest is confined to
        `/chat` by AppShell's guest guard — so for them these are not
        options, they are dead ends that bounce straight back to `/login`.
        Public Marketplace navigation remains available to guests below.
      */}
      {!isGuest && (
        <>
          <MenuItem onClick={() => go('/account')}>
            <MenuItemIcon>
              <PersonIcon />
            </MenuItemIcon>
            Account
          </MenuItem>
          <MenuItem
            onClick={() => go(ACCOUNT_PUBLIC_PROFILE_PATH)}
            data-testid="account-public-profile-row"
          >
            <MenuItemIcon>
              <GlobeIcon />
            </MenuItemIcon>
            Public profile
          </MenuItem>
          <MenuItem
            onClick={() => go('/download')}
            data-dd-action-name="Download app"
          >
            <MenuItemIcon>
              <DownloadIcon />
            </MenuItemIcon>
            Download app
          </MenuItem>
        </>
      )}
      <MenuItem
        onClick={() => go(PUBLIC_SHARE_DIRECTORY_PATH)}
        data-testid="account-marketplace-row"
      >
        <MenuItemIcon>
          <CustomizeIcon />
        </MenuItemIcon>
        {CUSTOMIZE_LABEL}
      </MenuItem>
      {/* Menu visibility only — the page and API guards remain authoritative. */}
      {!isGuest && externalAgentsEnabled ? (
        <AccountMenuExternalAgentsItem onOpenPath={go} />
      ) : null}
      {!isGuest && (
        <>
          {/*
            Menu visibility only — direct-page and API guards remain the
            authoritative authorization boundary for the Admin area.
          */}
          {user.role === 'ADMIN' && (
            <MenuItem onClick={() => go('/admin')}>
              <MenuItemIcon>
                <ShieldIcon />
              </MenuItemIcon>
              Admin
            </MenuItem>
          )}
          <MenuDivider />
        </>
      )}
      {/*
        Unlike the nav rows, the dark-mode control is an in-place setting and
        intentionally does NOT close the menu: keeping it open lets the user
        flip the switch and see the app change without reopening the menu. The
        label and icon reflect the current mode ("Dark mode" / "Light mode"),
        and the `mounted` guard keeps them in a stable state until hydration to
        avoid an SSR mismatch.
      */}
      <MenuItem
        role="menuitemcheckbox"
        aria-checked={isDark}
        aria-label={isDark ? 'Dark mode' : 'Light mode'}
        data-testid="account-dark-mode-switch"
        onClick={() => setTheme(isDark ? 'light' : 'dark')}
      >
        <MenuItemIcon>{isDark ? <MoonIcon /> : <SunIcon />}</MenuItemIcon>
        <span className="flex-1">{isDark ? 'Dark mode' : 'Light mode'}</span>
        <CompactToggleIndicator checked={isDark} size="lg" />
      </MenuItem>
      {!isGuest ? (
        <MenuItem
          data-testid="account-cookie-preferences-row"
          onClick={(): void => {
            // Closing first returns focus to the persistent account trigger;
            // the modal then captures that as its restoration target.
            onNavigate();
            openPreferences();
          }}
        >
          <MenuItemIcon>
            <PrivacyIcon />
          </MenuItemIcon>
          Cookie preferences
        </MenuItem>
      ) : null}
      <MenuDivider />
      {isGuest ? (
        <MenuLinkItem
          href={GUEST_SIGN_IN_HREF}
          data-testid="account-sign-in-row"
        >
          <MenuItemIcon tone="tertiary">
            <LoginIcon />
          </MenuItemIcon>
          Sign in
        </MenuLinkItem>
      ) : (
        <>
          <MenuItem
            disabled={signOutPending}
            onClick={() => void handleSignOut()}
          >
            <MenuItemIcon>
              <LogoutIcon />
            </MenuItemIcon>
            Sign out
          </MenuItem>
        </>
      )}
    </ActionMenuRowStyle>
  );
}

/**
 * The identity block above the item list: name, and for a real account the
 * email plus the subscription pill.
 *
 * A guest gets the name alone ("Guest", stamped at mint by `GUEST_USER_NAME`).
 * Their `email` is a synthesized `temp-<uuid>@guest.canopy.invalid` that exists
 * only because `User.email` is a unique non-null column, and their plan pill
 * has no billing chrome to read (the layout resolves none for guests) so it
 * falls through to the raw role text, "developer". Both are internal
 * bookkeeping, and rendering them here presents them as the visitor's identity.
 */
export function AccountMenuIdentity({
  user,
  isGuest = false,
  planPill,
}: {
  user: AccountMenuUser;
  isGuest?: boolean;
  planPill: ReactNode;
}): JSX.Element {
  return (
    <MenuLabel spacing="relaxed">
      <p className="text-s font-medium fg-primary">{user.name}</p>
      {!isGuest && (
        <>
          <p className="text-xs fg-secondary">{user.email}</p>
          <span className="pt-1 inline-block">{planPill}</span>
        </>
      )}
    </MenuLabel>
  );
}
