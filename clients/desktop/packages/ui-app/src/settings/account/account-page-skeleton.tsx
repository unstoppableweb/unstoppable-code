'use client';

import type { JSX, ReactNode } from 'react';
import {
  Button,
  DisplayAvatar,
  SettingsAddRow,
  SettingsRowsGroup,
  SettingsRowsSection,
  Skeleton,
  TextInput,
} from '@canopy/ui-shared/components';
import { Pencil } from '@canopy/ui-shared/icons/AppIcons';
import {
  CREDENTIAL_PROVIDER_ID,
  SOCIAL_PROVIDER_IDS,
  authSourceLabel,
  type SocialProviderId,
} from '@canopy/protocol/settings/account';
import { AccountProfileHeaderLayout } from './account-profile-header';
import {
  SignInMethodRow,
  TwoFactorRow,
  passwordSubtitle,
} from './sign-in-rows';

// The Account page's loading parts. Light on purpose: the host's loading
// frame draws `AccountPageSkeleton` before the page's chunk loads, and the
// page's sections draw the same parts while their own reads run, so both
// stand in with one shape. Sample data only; nothing here reads or writes.

/** The Profile section while the identity loads: the header, measured. */
export function AccountProfileSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading your profile">
      {/* `AccountPanel`'s section. */}
      <SettingsRowsSection ariaLabel="Profile">
        <AccountProfileHeaderLayout
          avatar={<DisplayAvatar name="Your name" size="2xl" />}
          avatarEdit={
            <span className="inline-flex">
              <Button
                size="compact"
                iconOnly
                variant="secondary"
                aria-label="Change profile photo"
              >
                <Pencil size={14} />
              </Button>
            </span>
          }
          nameInput={
            <TextInput
              inPlace
              align="center"
              aria-label="Name"
              value="Your name"
              readOnly
            />
          }
          email="name@example.com"
        />
      </SettingsRowsSection>
    </Skeleton>
  );
}

/** The Sign-in section's heading over its box. */
export function SignInSectionFrame({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SettingsRowsSection
      // "Sign-in" alone is a bare noun label (docs/ux-writing/sign-in.md);
      // the section also holds two-factor and API keys.
      title="Login and security"
      dataTestId="account-sign-in-section"
    >
      {children}
    </SettingsRowsSection>
  );
}

/**
 * The Sign-in rows most accounts show, measured into bars until the login
 * methods are read: Password (where email and password sign-in is on), a
 * linked Google, Link GitHub, then two-factor off. Until the route's sign-in
 * settings are read, both kinds of sign-in count as on, as they are for
 * almost every account.
 */
export function SignInRowsSkeleton({
  emailPasswordAuthEnabled = true,
  linkableProviders = SOCIAL_PROVIDER_IDS,
}: {
  readonly emailPasswordAuthEnabled?: boolean;
  readonly linkableProviders?: readonly SocialProviderId[];
}): JSX.Element {
  const sampleButton = (label: string): JSX.Element => (
    <Button size="compact" variant="ghost">
      {label}
    </Button>
  );
  return (
    <Skeleton
      loading
      label="Loading login methods"
      testId="settings-skeleton-form"
    >
      <SettingsRowsGroup>
        {emailPasswordAuthEnabled ? (
          <SignInMethodRow
            providerId={CREDENTIAL_PROVIDER_ID}
            title="Password"
            subtitle={passwordSubtitle(true)}
            control={sampleButton('Change password')}
          />
        ) : null}
        {linkableProviders.includes('google') ? (
          <SignInMethodRow
            providerId="google"
            title={authSourceLabel('google')}
            subtitle="Linked 1/1/2026."
            control={sampleButton('Remove')}
          />
        ) : null}
        {linkableProviders.includes('github') ? (
          <SignInMethodRow
            providerId="github"
            title={authSourceLabel('github')}
            control={sampleButton(`Link ${authSourceLabel('github')}`)}
          />
        ) : null}
        <TwoFactorRow enabled={false} control={sampleButton('Enable 2FA')} />
      </SettingsRowsGroup>
    </Skeleton>
  );
}

/**
 * `/account` and `/account/security` while their route loads: Profile,
 * Login and security, then API keys, each as its section draws itself while
 * it loads. Active sessions adds itself at the bottom later, so it has no
 * place here.
 */
export function AccountPageSkeleton(): JSX.Element {
  // The account frame's body spacing between sections.
  return (
    <div className="flex flex-col gap-10">
      <AccountProfileSkeleton />
      <SignInSectionFrame>
        <SignInRowsSkeleton />
      </SignInSectionFrame>
      {/* `ApiKeysPanel` as it reads with no keys, as most accounts have. */}
      <SettingsRowsSection title="API keys">
        <Skeleton loading label="Loading API keys">
          <SettingsRowsGroup>
            <SettingsAddRow label="Create key" />
          </SettingsRowsGroup>
        </Skeleton>
      </SettingsRowsSection>
    </div>
  );
}
