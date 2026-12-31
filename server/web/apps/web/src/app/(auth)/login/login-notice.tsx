import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/components';
import type { LoginNotice } from '@/lib/login-notice';
import type { EmailAuthStep } from './email-auth-state';

export interface OwnSourcesOffered {
  readonly keys: boolean;
  readonly gateway: boolean;
}

function ownSourcesSentence({ keys, gateway }: OwnSourcesOffered): string {
  if (keys && gateway)
    return 'Then connect a Claude API key, ChatGPT API key, AI gateway, or buy credits.';
  if (keys)
    return 'Then connect a Claude API key, ChatGPT API key, or buy credits.';
  return 'Then connect an AI gateway or buy credits.';
}

export function LoginNoticeLine({
  notice,
  step,
  ownSourcesOffered = { keys: false, gateway: false },
}: {
  readonly notice: LoginNotice | null;
  readonly step: EmailAuthStep;
  readonly ownSourcesOffered?: OwnSourcesOffered;
}): JSX.Element | null {
  if (notice !== 'credits') return null;
  if (step !== 'signin' && step !== 'signup') return null;
  const offered = ownSourcesOffered.keys || ownSourcesOffered.gateway;
  return (
    <Notice
      role="none"
      title={
        offered
          ? step === 'signup'
            ? 'Sign up to continue'
            : 'Log in to continue'
          : 'Chats use AI Credits'
      }
      className="w-full"
      data-testid="login-credits-notice"
    >
      {offered
        ? ownSourcesSentence(ownSourcesOffered)
        : step === 'signup'
          ? 'You can buy credits after you sign up.'
          : 'You can buy credits after you log in.'}
    </Notice>
  );
}
