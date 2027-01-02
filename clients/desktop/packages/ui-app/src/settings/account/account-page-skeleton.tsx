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

export function AccountProfileSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading your profile">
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

export function SignInSectionFrame({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SettingsRowsSection
      title="Login and security"
      dataTestId="account-sign-in-section"
    >
      {children}
    </SettingsRowsSection>
  );
}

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

export function AccountPageSkeleton(): JSX.Element {
  return (
    <div className="flex flex-col gap-10">
      <AccountProfileSkeleton />
      <SignInSectionFrame>
        <SignInRowsSkeleton />
      </SignInSectionFrame>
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
