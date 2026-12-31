'use client';

import type { JSX, ReactNode } from 'react';
import {
  GitHubIcon,
  Globe,
  Lock,
  Smartphone,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  GoogleIcon,
  SingleSignOnIcon,
  UnstoppableDomainsIcon,
} from '@canopy/ui-shared/icons';
import {
  SettingsMarkLabel,
  SettingsRowsRow,
} from '@canopy/ui-shared/components';
import {
  CREDENTIAL_PROVIDER_ID,
  SSO_SERVER_PROVIDER_ID,
  UD_PROVIDER_ID,
} from '@canopy/protocol/settings/account';

// The Login and security box's rows as they draw, without what they do: the
// real rows (`SecurityPanel`, `TwoFactorSetupPanel`) and the loading
// skeleton draw through these. Light on purpose: the host's loading frame
// draws the skeleton before the page's chunk loads.

/**
 * The mark of a sign-in method: the real logo for Google, GitHub and
 * Unstoppable Domains, the neutral key mark for single sign-on and the lock
 * for a password. Unrecognized providers take the globe. A `Map`, so a
 * provider id such as `constructor` finds no inherited member.
 */
const AUTH_SOURCE_MARKS: ReadonlyMap<string, JSX.Element> = new Map([
  // The G fills its whole box, where the other marks leave a margin in
  // theirs: at 16px it is drawn as tall as they are at 18px (about 15px).
  ['google', <GoogleIcon size={16} />],
  ['github', <GitHubIcon size="md" className="shrink-0 fg-primary" />],
  [UD_PROVIDER_ID, <UnstoppableDomainsIcon size={18} />],
  // Explicit entry, not the `Globe` fallback: without it an SSO row renders
  // the fallback globe and every test still passes.
  [SSO_SERVER_PROVIDER_ID, <SingleSignOnIcon size={18} />],
  [
    CREDENTIAL_PROVIDER_ID,
    <Lock size="md" className="shrink-0" data-testid="auth-source-lock-icon" />,
  ],
]);

const FALLBACK_AUTH_SOURCE_MARK = <Globe size="md" className="shrink-0" />;

function authSourceMark(providerId: string): JSX.Element {
  return AUTH_SOURCE_MARKS.get(providerId) ?? FALLBACK_AUTH_SOURCE_MARK;
}

/** A sign-in method's row: its mark, name and state line, and its actions. */
export function SignInMethodRow({
  providerId,
  title,
  subtitle,
  dataTestId,
  control,
  children,
}: {
  readonly providerId: string;
  readonly title: string;
  readonly subtitle?: ReactNode;
  readonly dataTestId?: string;
  readonly control?: ReactNode;
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <SettingsRowsRow
      label={
        <SettingsMarkLabel
          mark={authSourceMark(providerId)}
          title={title}
          subtitle={subtitle}
        />
      }
      dataTestId={dataTestId}
      control={control}
    >
      {children}
    </SettingsRowsRow>
  );
}

/** The Password row's state line while nothing else is being said. */
export function passwordSubtitle(hasCredential: boolean): string {
  return hasCredential
    ? 'Log in with your email and a password.'
    : 'Not set. Set one to log in with your email.';
}

/** The two-factor row: on or off, and its actions. */
export function TwoFactorRow({
  enabled,
  control,
  children,
}: {
  readonly enabled: boolean;
  readonly control?: ReactNode;
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <SettingsRowsRow
      label={
        <SettingsMarkLabel
          mark={<Smartphone size="md" className="shrink-0" />}
          title="Two-factor authentication"
          subtitle={
            enabled
              ? 'On. Logging in asks for a code from your authenticator app.'
              : 'Ask for a code from an authenticator app when you log in.'
          }
        />
      }
      dataTestId="account-two-factor-row"
      control={control}
    >
      {children}
    </SettingsRowsRow>
  );
}
