'use client';

import { useRef, type JSX, type RefObject } from 'react';
import {
  Button,
  DialogModal,
  type GuestModelGateSubject,
} from '@canopy/ui-shared/components';
import { UnlockDialog } from '@canopy/ui-app/credits';
import { WEB_CREDITS_PURCHASE_MODE } from '@/components/billing/web-credits-purchase-provider';
import { AUTH_NAV_ROUTES, CHAT_PAGE } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM, sanitizeCallbackURL } from '@/lib/callback-url';

export interface SignInCtaDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly body: string;
  readonly dismissLabel?: string;
  readonly signInLabel?: string;
  readonly callbackUrl?: string;
  readonly onDismiss: () => void;
  readonly onSignIn?: () => void;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  readonly dataTestId?: string;
  readonly modelGate?: GuestModelGateSubject;
}

const DEFAULT_TEST_ID = 'sign-in-cta-dialog';

export function SignInCtaDialog({
  open,
  title,
  body,
  dismissLabel = 'Not now',
  signInLabel = 'Log in',
  callbackUrl = CHAT_PAGE,
  onDismiss,
  onSignIn,
  restoreFocusRef,
  dataTestId = DEFAULT_TEST_ID,
  modelGate,
}: SignInCtaDialogProps): JSX.Element | null {
  const dismissRef = useRef<HTMLButtonElement | null>(null);
  const signInRef = useRef<HTMLAnchorElement | null>(null);

  if (!open) return null;

  const href = `${AUTH_NAV_ROUTES.login}?${new URLSearchParams({
    [CALLBACK_URL_PARAM]: sanitizeCallbackURL(callbackUrl),
  }).toString()}`;

  if (modelGate) {
    return (
      <UnlockDialog
        owner={{ kind: 'unknown' }}
        purchase={{ mode: WEB_CREDITS_PURCHASE_MODE }}
        progress={{ kind: 'offer' }}
        guest={{
          subject: modelGate,
          initialFocusRef: signInRef,
          renderSignIn: (label): JSX.Element => (
            <Button
              ref={signInRef}
              href={href}
              variant="primary"
              size="lg"
              className="w-full"
              onClick={onSignIn}
              onAuxClick={(event): void => {
                if (event.button === 1) onSignIn?.();
              }}
              data-testid={`${dataTestId}-sign-in`}
            >
              {label}
            </Button>
          ),
        }}
        onDismiss={onDismiss}
        {...(restoreFocusRef === undefined
          ? {}
          : { restoreFocus: { ref: restoreFocusRef } })}
        dataTestId={dataTestId}
        testIdPrefix={dataTestId}
      />
    );
  }

  return (
    <DialogModal
      inset="flush"
      onClose={onDismiss}
      title={title}
      maxWidth="md"
      dataTestId={dataTestId}
      trapFocus
      initialFocusRef={dismissRef}
      restoreFocusRef={restoreFocusRef}
    >
      <div className="flex flex-col gap-4 px-6 pb-6 pt-4">
        <p className="text-s fg-secondary">{body}</p>
        <div className="flex items-center justify-end gap-2">
          <Button
            ref={dismissRef}
            variant="secondary"
            size="lg"
            onClick={onDismiss}
            data-testid={`${dataTestId}-dismiss`}
          >
            {dismissLabel}
          </Button>
          <Button
            href={href}
            variant="primary"
            size="lg"
            onClick={onSignIn}
            onAuxClick={(event): void => {
              if (event.button === 1) onSignIn?.();
            }}
            data-testid={`${dataTestId}-sign-in`}
          >
            {signInLabel}
          </Button>
        </div>
      </div>
    </DialogModal>
  );
}
