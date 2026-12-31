import type { JSX, Ref } from 'react';
import { Button } from '../primitives/Button';
import { GitHubIcon } from '../icons/AppIcons';
import { GoogleIcon } from '../icons/GoogleIcon';
import { SingleSignOnIcon } from '../icons/SingleSignOnIcon';

/** Identity providers a sign-in screen can offer as a button. */
export type AuthProviderButtonId = 'google' | 'github' | 'sso-server';

/**
 * Provider wording follows each provider's own button guidance ("Continue
 * with Google"); the brand glyphs keep their provider-owned colors.
 */
const PROVIDER_BUTTONS: Record<
  AuthProviderButtonId,
  { label: string; testId: string; icon: () => JSX.Element }
> = {
  google: {
    label: 'Continue with Google',
    testId: 'login-google-signin',
    icon: () => <GoogleIcon />,
  },
  github: {
    label: 'Continue with GitHub',
    testId: 'login-github-signin',
    icon: () => <GitHubIcon size={18} />,
  },
  'sso-server': {
    label: 'Continue with Single Sign-On',
    testId: 'login-sso-signin',
    icon: () => <SingleSignOnIcon />,
  },
};

export interface AuthProviderButtonProps {
  provider: AuthProviderButtonId;
  onClick: () => void;
  disabled?: boolean;
  /** Centered (marketing) or leading-aligned (app) content. */
  align?: 'center' | 'start';
  /** Replaces the default testid, for a host that already pins one. */
  testId?: string;
  /** For a host dialog that focuses this button first. */
  buttonRef?: Ref<HTMLButtonElement>;
}

/**
 * One identity-provider button, shared by the web login page and the desktop
 * account screen (CAN-10018) so both show the same label, glyph and order.
 */
export function AuthProviderButton({
  provider,
  onClick,
  disabled = false,
  align = 'start',
  testId,
  buttonRef,
}: AuthProviderButtonProps): JSX.Element {
  const button = PROVIDER_BUTTONS[provider];
  return (
    <Button
      ref={buttonRef}
      type="button"
      data-testid={testId ?? button.testId}
      onClick={onClick}
      disabled={disabled}
      variant="secondary"
      size="lg"
      leadingIcon
      data-auth-action="provider"
      className={align === 'center' ? 'w-full' : 'w-full justify-start'}
    >
      {button.icon()}
      {button.label}
    </Button>
  );
}
