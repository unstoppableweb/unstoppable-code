'use client';

import { Surface } from '@canopy/ui-shared/components';
import { useEffect, useMemo, useState, type FormEvent, type JSX } from 'react';
import {
  Elements,
  PaymentElement,
  useElements,
  useStripe,
} from '@stripe/react-stripe-js';
import type { StripePaymentElementChangeEvent } from '@stripe/stripe-js';
import { Button, DialogModal, ErrorBanner } from '@canopy/ui-shared/components';
import type { BillingPaymentMethodSummary as PaymentMethodSummary } from '@canopy/protocol/billing';
import { BILLING_CARD_DECLINED_ERROR } from '@canopy/app-state/billing';
import { getBrowserStripe } from './stripe-browser';
import { buildStripeAppearance } from './stripe-appearance';

const SETUP_ERROR = 'Unable to start card setup.';
const SAVE_ERROR = 'Unable to save card.';
const INCOMPLETE_ERROR = 'Card setup did not complete. Please try again.';

function failureStatus(failure: unknown): number | null {
  if (
    typeof failure !== 'object' ||
    failure === null ||
    !('status' in failure)
  ) {
    return null;
  }
  return typeof failure.status === 'number' ? failure.status : null;
}

type Status = 'loading' | 'ready' | 'error';

export interface PaymentMethodModalProps {
  publishableKey: string;
  createSetupIntent: () => Promise<{ clientSecret: string }>;
  confirmPaymentMethod: (
    setupIntentId: string,
  ) => Promise<PaymentMethodSummary>;
  onClose: () => void;
  onSaved: (summary: PaymentMethodSummary) => void;
  title?: string;
  submitLabel?: string;
  submittingLabel?: string;
  dataTestId?: string;
}

export function PaymentMethodModal({
  onClose,
  title = 'Add payment method',
  dataTestId = 'billing-payment-method-modal',
  ...capture
}: PaymentMethodModalProps): JSX.Element {
  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title={title}
      dataTestId={dataTestId}
      maxWidth="md"
    >
      <PaymentMethodCapture {...capture} onCancel={onClose} />
    </DialogModal>
  );
}

export interface PaymentMethodCaptureProps extends Pick<
  PaymentMethodModalProps,
  | 'publishableKey'
  | 'createSetupIntent'
  | 'confirmPaymentMethod'
  | 'onSaved'
  | 'submitLabel'
  | 'submittingLabel'
> {
  onCancel: () => void;
}

export function PaymentMethodCapture({
  publishableKey,
  createSetupIntent,
  confirmPaymentMethod,
  onCancel,
  onSaved,
  submitLabel = 'Save card',
  submittingLabel = 'Saving…',
}: PaymentMethodCaptureProps): JSX.Element {
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState<string | null>(null);

  const stripePromise = useMemo(
    () => getBrowserStripe(publishableKey),
    [publishableKey],
  );
  const appearance = useMemo(() => buildStripeAppearance(), []);

  useEffect(() => {
    let cancelled = false;
    const run = async (): Promise<void> => {
      try {
        const { clientSecret: secret } = await createSetupIntent();
        if (!cancelled) {
          setClientSecret(secret);
          setStatus('ready');
        }
      } catch {
        if (!cancelled) {
          setStatus('error');
          setError(SETUP_ERROR);
        }
      }
    };
    void run();
    return (): void => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      {status === 'loading' && (
        <p className="px-6 pb-6 pt-4 text-s fg-secondary">
          Loading payment form…
        </p>
      )}
      {status === 'error' && (
        <div className="px-6 pb-6 pt-4">
          <ErrorBanner
            errorSource="payment-method-capture"
            error={error}
            className=""
          />
        </div>
      )}
      {status === 'ready' && clientSecret && (
        <Elements stripe={stripePromise} options={{ clientSecret, appearance }}>
          <PaymentForm
            confirmPaymentMethod={confirmPaymentMethod}
            onSaved={onSaved}
            onCancel={onCancel}
            submitLabel={submitLabel}
            submittingLabel={submittingLabel}
          />
        </Elements>
      )}
    </>
  );
}

interface PaymentFormProps {
  confirmPaymentMethod: (
    setupIntentId: string,
  ) => Promise<PaymentMethodSummary>;
  onSaved: (summary: PaymentMethodSummary) => void;
  onCancel: () => void;
  submitLabel: string;
  submittingLabel: string;
}

function PaymentForm({
  confirmPaymentMethod,
  onSaved,
  onCancel,
  submitLabel,
  submittingLabel,
}: PaymentFormProps): JSX.Element {
  const stripe = useStripe();
  const elements = useElements();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!stripe || !elements || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await stripe.confirmSetup({
        elements,
        redirect: 'if_required',
      });
      if (result.error) {
        setError(result.error.message ?? SAVE_ERROR);
        setSubmitting(false);
        return;
      }
      const setupIntent = result.setupIntent;
      if (!setupIntent || setupIntent.status !== 'succeeded') {
        setError(INCOMPLETE_ERROR);
        setSubmitting(false);
        return;
      }
      const summary = await confirmPaymentMethod(setupIntent.id);
      onSaved(summary);
    } catch (err) {
      setError(
        failureStatus(err) === 402 ? BILLING_CARD_DECLINED_ERROR : SAVE_ERROR,
      );
      setSubmitting(false);
    }
  };

  const handleElementChange = (
    event: StripePaymentElementChangeEvent,
  ): void => {
    if (event.complete) {
      setError(null);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 pb-6 pt-4">
        <PaymentElement onChange={handleElementChange} />
        <ErrorBanner errorSource="payment-form" error={error} className="" />
      </div>
      <Surface
        variant="section"
        boundary="top"
        gap="inline"
        direction="row"
        padding="form-footer"
        className="shrink-0 items-center"
      >
        <Button
          type="submit"
          variant="primary"
          size="compact"
          disabled={!stripe || !elements || submitting}
          data-testid="billing-payment-method-submit"
        >
          {submitting ? submittingLabel : submitLabel}
        </Button>
        <Button
          type="button"
          size="compact"
          onClick={onCancel}
          disabled={submitting}
          data-testid="billing-payment-method-cancel"
        >
          Cancel
        </Button>
      </Surface>
    </form>
  );
}
