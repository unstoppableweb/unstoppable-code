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
  /** Sentence case, no terminal punctuation. */
  readonly title: string;
  readonly body: string;
  /** Defaults to 'Not now'. */
  readonly dismissLabel?: string;
  /** Defaults to 'Sign in'. */
  readonly signInLabel?: string;
  /** Post-sign-in destination; defaults to the Chat page. */
  readonly callbackUrl?: string;
  readonly onDismiss: () => void;
  /**
   * Fires on activation, before the navigation proceeds — the moment to stash
   * anything that has to survive the round trip.
   */
  readonly onSignIn?: () => void;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  /** Callers namespace their own instance; suffixes derive from it. */
  readonly dataTestId?: string;
  /** A locked model: the shared UnlockDialog's guest step, as on desktop. */
  readonly modelGate?: GuestModelGateSubject;
}

const DEFAULT_TEST_ID = 'sign-in-cta-dialog';

/**
 * Generic "you need an account to do this, here is the way in" prompt.
 *
 * Carries no feature vocabulary of its own: every caller supplies its own copy,
 * callback URL, and testid namespace, so the next surface a guest bounces off
 * (sharing, settings, an org invite) reuses this rather than growing a
 * near-duplicate.
 *
 * `ConfirmDialog` is deliberately not reused — its labels are fixed
 * Cancel/Confirm and its confirm control is a `<button>`, where this one has to
 * be a navigation anchor.
 */
export function SignInCtaDialog({
  open,
  title,
  body,
  dismissLabel = 'Not now',
  signInLabel = 'Sign in',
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

  // Built here rather than passed in so no caller can accidentally sign the
  // guest out first. better-auth's anonymous plugin merges the guest into the
  // account they sign into, and that merge only fires while the guest session
  // cookie is still present — destroying the session would strand everything
  // the guest had just created.
  const href = `${AUTH_NAV_ROUTES.login}?${new URLSearchParams({
    [CALLBACK_URL_PARAM]: sanitizeCallbackURL(callbackUrl),
  }).toString()}`;

  if (modelGate) {
    // A guest has no wallet to read; the sign-in comes first, and only the
    // dialog's close button or a click outside dismisses it.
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
      // Focus starts on the way out, not on the way in: a reflexive Enter
      // should dismiss the interruption rather than navigate away from work in
      // progress.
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
          {/* Keep native link actions available for the sign-in destination. */}
          <Button
            href={href}
            variant="primary"
            size="lg"
            onClick={onSignIn}
            onAuxClick={(event): void => {
              // `auxclick` also fires for right-click. Opening the context menu
              // to inspect or copy the URL is not sign-in activation and must
              // not persist a draft that could be restored later.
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
