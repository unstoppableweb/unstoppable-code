import type { JSX, Ref } from 'react';
import { Button } from '../primitives/Button';
import { GitHubIcon } from '../icons/AppIcons';
import { GoogleIcon } from '../icons/GoogleIcon';
import { SingleSignOnIcon } from '../icons/SingleSignOnIcon';

export type AuthProviderButtonId = 'google' | 'github' | 'sso-server';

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
  align?: 'center' | 'start';
  testId?: string;
  buttonRef?: Ref<HTMLButtonElement>;
}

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
