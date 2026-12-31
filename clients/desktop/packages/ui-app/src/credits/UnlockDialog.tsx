'use client';

import type { JSX, ReactNode, RefObject } from 'react';
import {
  resolveCreditsPrompt,
  type CreditsPromptOwner,
  type CreditsPurchaseMode,
} from '@canopy/app-state/billing/credits';
import {
  creditsPromptCopy,
  DialogModal,
  ErrorBanner,
  GuestModelGateContent,
  guestModelGateCopy,
  LoadingSpinner,
  MODEL_LIBRARY_UNLOCK_COPY,
  modelLibraryUnlockTitle,
  modelLibraryWaitingInBrowserBody,
  type GuestModelGateSubject,
  Button,
} from '@canopy/ui-shared/components';

const OPEN_FAILED_COPY = 'We couldn’t open your browser. Try again.';

export type UnlockDialogProgress =
  | { readonly kind: 'offer' }
  | { readonly kind: 'opened' }
  | { readonly kind: 'waiting'; readonly checking: boolean }
  | {
      readonly kind: 'timed-out';
      readonly checking: boolean;
      readonly opening: boolean;
      readonly newPurchaseFailed: boolean;
    }
  | { readonly kind: 'confirmed'; readonly applying: boolean }
  | { readonly kind: 'apply-failed'; readonly busy: boolean };

export interface UnlockDialogPurchase {
  readonly mode: CreditsPurchaseMode;
  readonly onStart?: () => void;
  readonly opening?: boolean;
  readonly openFailed?: boolean;
}

export interface UnlockDialogGuest {
  readonly subject: GuestModelGateSubject;
  readonly renderSignIn: (label: string) => ReactNode;
  readonly fallback?: {
    readonly label: string;
    readonly onActivate: () => void;
  };
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
}

export interface UnlockDialogFocusRestore {
  readonly ref?: RefObject<HTMLElement | null>;
  readonly when?: () => boolean;
}

export interface UnlockDialogProps {
  readonly guest?: UnlockDialogGuest;
  readonly owner: CreditsPromptOwner;
  readonly purchase: UnlockDialogPurchase;
  readonly progress: UnlockDialogProgress;
  readonly billingEnabled?: boolean;
  readonly modelLabel?: string;
  readonly onCheckNow?: () => void;
  readonly onNewPurchase?: () => void;
  readonly onRetrySelection?: () => void;
  readonly onDismiss: () => void;
  readonly hidden?: boolean;
  readonly ownerDocument?: Document;
  readonly restoreFocus?: UnlockDialogFocusRestore;
  readonly dataTestId: string;
  readonly testIdPrefix: string;
}

export interface UnlockDialogFrameProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly actions?: ReactNode;
  readonly onDismiss: () => void;
  readonly hidden?: boolean;
  readonly ownerDocument?: Document;
  readonly dataTestId: string;
}

export function UnlockDialogFrame({
  title,
  children,
  actions,
  onDismiss,
  hidden = false,
  ownerDocument,
  dataTestId,
}: UnlockDialogFrameProps): JSX.Element {
  return (
    <DialogModal
      onClose={onDismiss}
      title={title}
      maxWidth="sm"
      overlayClassName={hidden ? 'hidden' : ''}
      dataTestId={dataTestId}
      ownerDocument={ownerDocument}
    >
      <div className="flex flex-col gap-4">
        <div className="text-s leading-relaxed fg-secondary">{children}</div>
        {actions ? (
          <div className="flex flex-col gap-2 pointer-coarse:gap-4">
            {actions}
          </div>
        ) : null}
      </div>
    </DialogModal>
  );
}

export function UnlockDialog({
  guest,
  owner,
  purchase,
  progress,
  billingEnabled = true,
  modelLabel,
  onCheckNow,
  onNewPurchase,
  onRetrySelection,
  onDismiss,
  hidden = false,
  ownerDocument,
  restoreFocus,
  dataTestId,
  testIdPrefix,
}: UnlockDialogProps): JSX.Element {
  const prompt = resolveCreditsPrompt({
    billingEnabled,
    viewer: guest === undefined ? 'signed-in' : 'guest',
    owner,
    condition: 'model_locked',
    purchaseMode: purchase.mode,
    pending: progress.kind === 'waiting' || progress.kind === 'timed-out',
  });
  const copy = creditsPromptCopy(prompt.reason, prompt.audience);
  const id = (part: string): string => `${testIdPrefix}-${part}`;

  if (guest !== undefined) {
    const busy = guest.busy === true;
    const subject: GuestModelGateSubject =
      'copy' in guest.subject ||
      guest.subject.access !== 'needs_sign_in_then_purchase' ||
      prompt.primary === 'sign-in'
        ? guest.subject
        : { ...guest.subject, access: 'needs_sign_in' };
    return (
      <DialogModal
        inset="flush"
        onClose={onDismiss}
        title={guestGateTitle(subject, guest.fallback?.label)}
        maxWidth="sm"
        overlayClassName={hidden ? 'hidden' : ''}
        dataTestId={dataTestId}
        ownerDocument={ownerDocument}
        trapFocus
        {...(guest.initialFocusRef === undefined
          ? {}
          : { initialFocusRef: guest.initialFocusRef })}
        {...(restoreFocus?.ref === undefined
          ? {}
          : { restoreFocusRef: restoreFocus.ref })}
        {...(restoreFocus?.when === undefined
          ? {}
          : { restoreFocusWhen: restoreFocus.when })}
        closeButtonDisabled={busy}
        closeOnBackdrop={!busy}
        closeOnEscape={!busy}
      >
        <GuestModelGateContent
          subject={subject}
          {...(guest.fallback === undefined
            ? {}
            : { fallback: guest.fallback })}
          dataTestId={testIdPrefix}
          bodyTestId={id('needs-account')}
          busy={busy}
          error={guest.error ?? null}
          renderSignIn={guest.renderSignIn}
        />
      </DialogModal>
    );
  }

  const frame = (
    body: ReactNode,
    actions?: ReactNode,
    title: string = modelLibraryUnlockTitle(modelLabel),
  ): JSX.Element => (
    <UnlockDialogFrame
      title={title}
      onDismiss={onDismiss}
      hidden={hidden}
      dataTestId={dataTestId}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
      {...(actions === undefined ? {} : { actions })}
    >
      {body}
    </UnlockDialogFrame>
  );
  const checkNowButton = (
    checking: boolean,
    primary: boolean,
  ): JSX.Element | null =>
    onCheckNow === undefined ? null : (
      <Button
        size="compact"
        variant={primary ? 'primary' : 'secondary'}
        className="w-full"
        data-testid={id('unlock-check-now')}
        loading={checking}
        spinnerTestId={id('unlock-check-now-spinner')}
        loadingLabel={MODEL_LIBRARY_UNLOCK_COPY.checkingAction}
        onClick={onCheckNow}
      >
        {MODEL_LIBRARY_UNLOCK_COPY.checkNowAction}
      </Button>
    );

  switch (progress.kind) {
    case 'apply-failed':
      return frame(
        <span role="status" data-testid={id('unlock-apply-failed')}>
          {modelLabel === undefined
            ? MODEL_LIBRARY_UNLOCK_COPY.selectionFailed
            : `We couldn’t switch to ${modelLabel} just now.`}
        </span>,
        <Button
          size="compact"
          variant="primary"
          className="w-full"
          data-testid={id('unlock-use-model')}
          loading={progress.busy}
          spinnerTestId={id('unlock-use-model-spinner')}
          onClick={onRetrySelection}
        >
          {modelLabel === undefined
            ? MODEL_LIBRARY_UNLOCK_COPY.retrySelection
            : `Use ${modelLabel}`}
        </Button>,
        MODEL_LIBRARY_UNLOCK_COPY.confirmed,
      );
    case 'confirmed':
      return frame(
        <span
          role="status"
          data-testid={id('unlock-confirmed')}
          className="flex items-center gap-2"
        >
          {progress.applying && (
            <LoadingSpinner
              dataTestId={id('unlock-confirmed-spinner')}
              decorative
            />
          )}
          {MODEL_LIBRARY_UNLOCK_COPY.confirmed}
        </span>,
      );
    default:
      break;
  }

  if (prompt.primary === 'contact-admin') {
    return frame(
      <span data-testid={id('unlock-contact-admin')}>{copy.message}</span>,
    );
  }

  switch (progress.kind) {
    case 'timed-out': {
      const newPurchase = prompt.canPurchase && onNewPurchase !== undefined;
      return frame(
        <span
          data-testid={id('unlock-timed-out')}
          className="flex flex-col gap-2"
        >
          <span role="status" className="flex flex-col gap-1">
            <span className="fg-primary">
              {MODEL_LIBRARY_UNLOCK_COPY.timedOutTitle}
            </span>
            <span>{MODEL_LIBRARY_UNLOCK_COPY.timedOutBody}</span>
          </span>
          {newPurchase ? (
            <span data-testid={id('unlock-new-purchase-help')}>
              {MODEL_LIBRARY_UNLOCK_COPY.newPurchaseHelp}
            </span>
          ) : null}
          {progress.newPurchaseFailed ? (
            <ErrorBanner
              errorSource="model-recovery-unlock-failed"
              error={OPEN_FAILED_COPY}
              className=""
              testId={id('unlock-failed')}
            />
          ) : null}
        </span>,
        <>
          {checkNowButton(progress.checking, true)}
          {newPurchase ? (
            <Button
              size="compact"
              variant="secondary"
              className="w-full"
              data-testid={id('unlock-new-purchase')}
              loading={progress.opening}
              spinnerTestId={id('unlock-new-purchase-spinner')}
              onClick={onNewPurchase}
            >
              {MODEL_LIBRARY_UNLOCK_COPY.newPurchaseAction}
            </Button>
          ) : null}
        </>,
      );
    }
    case 'waiting':
      return frame(
        <span role="status" data-testid={id('unlock-waiting')}>
          {modelLibraryWaitingInBrowserBody(modelLabel)}
        </span>,
        checkNowButton(progress.checking, false) ?? undefined,
      );
    case 'opened':
      return frame(
        <span role="status" data-testid={id('unlock-waiting')}>
          {modelLibraryWaitingInBrowserBody()}
        </span>,
      );
    default:
      break;
  }

  const onStart = purchase.onStart;
  return frame(
    <span data-testid={id('unlock')} className="flex flex-col gap-2">
      <span>{copy.message}</span>
      {purchase.openFailed === true ? (
        <ErrorBanner
          errorSource="model-recovery-unlock-failed"
          error={OPEN_FAILED_COPY}
          className=""
          testId={id('unlock-failed')}
        />
      ) : null}
    </span>,
    prompt.primary === 'buy' && onStart !== undefined ? (
      <Button
        size="compact"
        variant="primary"
        className="w-full"
        data-testid={id('unlock-purchase')}
        loading={purchase.opening === true}
        spinnerTestId={id('unlock-purchase-spinner')}
        onClick={onStart}
      >
        {copy.action}
      </Button>
    ) : undefined,
  );
}

function guestGateTitle(
  subject: GuestModelGateSubject,
  fallbackLabel: string | undefined,
): string {
  return 'copy' in subject
    ? subject.copy.title
    : guestModelGateCopy({
        ...subject,
        ...(fallbackLabel === undefined ? {} : { fallbackLabel }),
      }).title;
}
