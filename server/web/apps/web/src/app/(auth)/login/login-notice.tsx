import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/components';
import type { LoginNotice } from '@/lib/login-notice';
import type { EmailAuthStep } from './email-auth-state';

/** The own sources a new account may connect, by their flags. */
export interface OwnSourcesOffered {
  readonly keys: boolean;
  readonly gateway: boolean;
}

/** What to connect after signing in, naming only what is offered. */
function ownSourcesSentence({ keys, gateway }: OwnSourcesOffered): string {
  // One list with a single "or", in the order the provider list offers them.
  if (keys && gateway)
    return 'Then connect a Claude API key, ChatGPT API key, AI gateway, or buy credits.';
  if (keys)
    return 'Then connect a Claude API key, ChatGPT API key, or buy credits.';
  return 'Then connect an AI gateway or buy credits.';
}

/**
 * A notice above the sign-in options saying what a chat runs on (CAN-7493).
 * It is the shared `Notice` tray rather than a line of body copy, so it
 * stands apart from the card's intro text. It follows the step rather than
 * the URL, because the in-form toggle between sign up and sign in leaves the
 * query string alone. It names no price, and says nothing about the saved
 * message: the callback carries that on its own. Where a new account can
 * connect its own key or AI gateway (CAN-7502), it names those before
 * buying credits, so signing in doesn't read as paying to try.
 */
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
            : 'Sign in to continue'
          : 'Chats use AI Credits'
      }
      className="w-full"
      data-testid="login-credits-notice"
    >
      {offered
        ? ownSourcesSentence(ownSourcesOffered)
        : step === 'signup'
          ? 'You can buy credits after you sign up.'
          : 'You can buy credits after you sign in.'}
    </Notice>
  );
}
