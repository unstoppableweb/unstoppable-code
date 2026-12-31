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
import { SidebarAccountMenuActions } from '@canopy/ui-app';
import { AccountMenuExternalAgentsItem } from '@canopy/ui-app/external-agents/AccountMenuExternalAgentsItem';
import { useExternalAgentsNavEnabled } from '@/components/external-agents/external-agents-nav';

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
  isGuest?: boolean;
  onNavigate: () => void;
  onFeedback?: () => void;
}

export function AccountMenuItems({
  user,
  isGuest = false,
  onNavigate,
  onFeedback,
}: AccountMenuItemsProps): JSX.Element {
  const router = useRouter();
  const { resolvedTheme, setTheme } = useTheme();
  const { openPreferences } = useCookieConsent();
  const externalAgentsEnabled = useExternalAgentsNavEnabled();
  const mounted = useHasMounted();
  const [signOutPending, setSignOutPending] = useState(false);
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
    await signOutLocally((href) => router.push(href));
    if (user.accountKey !== undefined)
      clearRepositoryCreateDraft(user.accountKey);
    onNavigate();
  };

  return (
    <ActionMenuRowStyle>
      {!isGuest && (
        <>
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
      {!isGuest && externalAgentsEnabled ? (
        <AccountMenuExternalAgentsItem onOpenPath={go} />
      ) : null}
      {!isGuest && (
        <>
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
      {!isGuest && (
        <SidebarAccountMenuActions
          onClose={onNavigate}
          settings={{
            href: '/account',
            onNavigate: (href) => router.push(href),
          }}
          {...(onFeedback ? { onFeedback } : {})}
        />
      )}
      <MenuDivider />
      {isGuest ? (
        <MenuLinkItem
          href={GUEST_SIGN_IN_HREF}
          data-testid="account-sign-in-row"
        >
          <MenuItemIcon tone="tertiary">
            <LoginIcon />
          </MenuItemIcon>
          Log in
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
