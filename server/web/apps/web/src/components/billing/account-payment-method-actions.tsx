'use client';

import { reportWebAppError } from '@/lib/web-app-error';
import { useCallback, useState, type JSX } from 'react';
import {
  Button,
  ConfirmDialog,
  ErrorBanner,
  Tooltip,
} from '@canopy/ui-shared/components';
import { Pencil, Trash2 } from '@canopy/ui-shared/icons/AppIcons';
import { formatCardLabel } from '@canopy/ui-shared/lib';
import type { PersonalPaymentMethodActionsSlotProps } from '@canopy/ui-app/settings/billing/billing-settings-slots';
import { PaymentMethodModal } from '@/components/billing/payment-method-modal';
import { useStripePublishableKey } from '@/components/stripe-publishable-key-provider';
import {
  confirmAccountPaymentMethod,
  createAccountSetupIntent,
} from '@/lib/billing/account-payment-actions';
import { BILLING_API_ROUTES } from '@/lib/billing-api-contracts';
import { fetchBackendUrl } from '@/lib/backend-api/base';

const DELETE_CARD_ERROR = 'Unable to remove card.';

/**
 * The personal saved card's affordances: an "Add card" CTA when there is no
 * card, or Edit / Delete icons when one is on file. Owns the add/replace modal
 * and the destructive delete confirm dialog. Renders no card container of its
 * own — it lives inside the shared saved-card subcard.
 *
 * `openRequestId` opens the add/replace modal on arrival (a desktop "Add card"
 * or "Manage payment method" handoff), once per request id. Opening never
 * saves anything: the modal keeps its own explicit submit.
 */
export function PaymentMethodActions({
  paymentMethod,
  onCardMutated,
  openRequestId,
}: PersonalPaymentMethodActionsSlotProps): JSX.Element | null {
  const publishableKey = useStripePublishableKey();
  const [modalOpen, setModalOpen] = useState(false);
  const [handledRequestId, setHandledRequestId] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Adopt a new open request without an effect ("adjusting state on prop
  // change"): each request id opens the modal at most once.
  if (openRequestId !== null && openRequestId !== handledRequestId) {
    setHandledRequestId(openRequestId);
    setModalOpen(true);
  }

  const handleDelete = useCallback(async (): Promise<void> => {
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetchBackendUrl(BILLING_API_ROUTES.paymentMethod, {
        method: 'DELETE',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error(`Unexpected status ${res.status}`);
      }
      setConfirmDeleteOpen(false);
      // Reuse the post-save refresh so the panel reflects the removed card.
      onCardMutated();
    } catch (error) {
      setDeleteError(DELETE_CARD_ERROR);
      reportWebAppError(error, { surface: 'window' });
    } finally {
      setDeleting(false);
    }
  }, [onCardMutated]);

  if (publishableKey === null) return null;

  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      {paymentMethod ? (
        <div className="flex items-center gap-1">
          <Tooltip label="Edit payment method">
            <Button
              size="compact"
              variant="secondary"
              iconOnly
              onClick={() => setModalOpen(true)}
              aria-label="Edit payment method"
              data-testid="billing-edit-card-button"
            >
              <Pencil size={14} aria-hidden="true" />
            </Button>
          </Tooltip>
          <Tooltip label="Delete payment method">
            <Button
              size="compact"
              variant="secondary"
              iconOnly
              onClick={() => setConfirmDeleteOpen(true)}
              aria-label="Delete payment method"
              data-testid="billing-delete-card-button"
            >
              <Trash2 size={14} aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      ) : (
        <Button
          size="compact"
          variant="secondary"
          onClick={() => setModalOpen(true)}
          data-testid="billing-add-card-button"
        >
          Add card
        </Button>
      )}

      <ErrorBanner
        errorSource="payment-method-actions-delete"
        className=""
        error={deleteError}
      />

      {modalOpen && (
        <PaymentMethodModal
          publishableKey={publishableKey}
          createSetupIntent={createAccountSetupIntent}
          confirmPaymentMethod={confirmAccountPaymentMethod}
          dataTestId="billing-payment-method-modal"
          onClose={() => setModalOpen(false)}
          onSaved={() => {
            setModalOpen(false);
            onCardMutated();
          }}
        />
      )}
      {confirmDeleteOpen && (
        <ConfirmDialog
          title="Delete payment method"
          message={
            paymentMethod
              ? `Remove ${formatCardLabel(
                  paymentMethod.brand,
                  paymentMethod.last4,
                )} from your account? You can add a new card at any time.`
              : 'Remove this payment method from your account?'
          }
          confirmLabel="Delete card"
          busyLabel="Deleting…"
          busy={deleting}
          destructive
          onConfirm={() => void handleDelete()}
          onCancel={() => {
            if (!deleting) {
              setConfirmDeleteOpen(false);
            }
          }}
          dataTestId="billing-delete-card-dialog"
        />
      )}
    </div>
  );
}
