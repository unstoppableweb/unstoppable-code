'use client';

import { useState, type JSX } from 'react';
import {
  Button,
  ConfirmDialog,
  ErrorBanner,
  Tooltip,
} from '@canopy/ui-shared/components';
import type { SettingsFailure } from '@canopy/ui-app/settings/errors';
import { Pencil, Trash2 } from '@canopy/ui-shared/icons/AppIcons';
import type { OrganizationPaymentMethodActionsSlotProps } from '@canopy/ui-app/settings/billing/billing-settings-slots';
import {
  ORG_BILLING_KNOWN_ERRORS,
  useBillingErrorCopy,
} from '@canopy/ui-app/settings/billing/billing-error-copy';
import { PaymentMethodModal } from '@/components/billing/payment-method-modal';
import { useStripePublishableKey } from '@/components/stripe-publishable-key-provider';
import {
  confirmOrgPaymentMethod,
  createOrgSetupIntent,
  deleteOrgPaymentMethod,
} from '@/components/billing/team-billing-api';

/**
 * The organization saved card's OWNER affordances: "Add card" when there is
 * none, or Edit / Delete icons beside the card on file. Add/Edit open the
 * shared themed capture modal (a bare card save), and Delete confirms first. The shared subcard places the
 * buttons beside its card summary and the error and dialogs below it.
 *
 * `openRequestId` opens the add/replace modal on arrival (a desktop payment
 * handoff), once per request id. Opening never saves anything.
 */
export function TeamPaymentMethodActions({
  organizationId: orgId,
  hasCard,
  cardLabel,
  onSaved,
  onRemoved,
  openRequestId,
  children,
}: OrganizationPaymentMethodActionsSlotProps): JSX.Element {
  const publishableKey = useStripePublishableKey();
  const [modalOpen, setModalOpen] = useState(false);
  const [handledRequestId, setHandledRequestId] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<SettingsFailure | null>(null);
  const errorCopy = useBillingErrorCopy('billing:organization-payment-method');

  // Each request id opens the modal at most once ("adjusting state on prop
  // change", no effect).
  if (openRequestId !== null && openRequestId !== handledRequestId) {
    setHandledRequestId(openRequestId);
    setModalOpen(true);
  }

  const handleDelete = async (): Promise<void> => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteOrgPaymentMethod(orgId);
      setConfirmDeleteOpen(false);
      onRemoved();
    } catch (err) {
      setDeleteError(
        errorCopy.actionFailure(err, {
          action: 'remove the card',
          known: ORG_BILLING_KNOWN_ERRORS,
        }),
      );
    } finally {
      setDeleting(false);
    }
  };

  const actions =
    publishableKey === null ? null : hasCard ? (
      <div className="flex shrink-0 items-center gap-1">
        <Tooltip label="Edit payment method">
          <Button
            size="compact"
            variant="secondary"
            iconOnly
            onClick={() => setModalOpen(true)}
            aria-label="Edit payment method"
            data-testid="team-billing-edit-card"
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
            data-testid="team-billing-delete-card"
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
        data-testid="team-billing-add-card"
      >
        Add card
      </Button>
    );

  const after = (
    <>
      <div className="pt-2 empty:hidden">
        <ErrorBanner
          errorSource="team-payment-method-actions-delete"
          className=""
          error={deleteError?.copy}
          details={deleteError?.details}
        />
      </div>

      {modalOpen && publishableKey ? (
        <PaymentMethodModal
          publishableKey={publishableKey}
          createSetupIntent={() => createOrgSetupIntent(orgId)}
          confirmPaymentMethod={(setupIntentId) =>
            confirmOrgPaymentMethod(orgId, setupIntentId)
          }
          dataTestId="team-billing-payment-method-modal"
          onClose={() => setModalOpen(false)}
          onSaved={(summary) => {
            setModalOpen(false);
            onSaved(summary);
          }}
        />
      ) : null}

      {confirmDeleteOpen ? (
        <ConfirmDialog
          title="Delete payment method"
          message={
            cardLabel !== null
              ? `Remove ${cardLabel} from this organization? You can add a new card at any time.`
              : 'Remove this payment method from the organization?'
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
          dataTestId="team-billing-delete-card-dialog"
        />
      ) : null}
    </>
  );

  return <>{children({ actions, after })}</>;
}
