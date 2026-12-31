'use client';

import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react';
import { DialogModal } from '../primitives/DialogModal';
import { focusableWithin } from '../lib/focusable';
import { Button } from '../primitives/Button';

export interface ShareInstallDialogPrimary {
  readonly label: ReactNode;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly busyLabel?: string;
  readonly testId?: string;
  readonly spinnerTestId?: string;
}

export interface ShareInstallDialogProps {
  readonly title: ReactNode;
  readonly typeLabel?: string;
  readonly publisher?: ReactNode;
  readonly description?: string;
  readonly effect?: ReactNode;
  readonly inputs?: ReactNode;
  readonly blocker?: ReactNode;
  readonly status?: ReactNode;
  readonly statusTestId?: string;
  readonly loading?: ReactNode;
  readonly primary?: ShareInstallDialogPrimary;
  readonly menu?: ReactNode;
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly dataTestId?: string;
  readonly titleId?: string;
}

export function ShareInstallDialog({
  title,
  typeLabel,
  publisher,
  description,
  effect,
  inputs,
  blocker,
  status,
  statusTestId = 'share-install-status',
  loading,
  primary,
  menu,
  busy = false,
  onClose,
  dataTestId = 'share-install-dialog',
  titleId = 'share-install-dialog-title',
}: ShareInstallDialogProps): JSX.Element {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const primaryDisabled = primary?.disabled === true || primary?.busy === true;
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const doc = body.ownerDocument;
    const active = doc.activeElement;
    const card = body.closest('[role="dialog"]');
    const stranded =
      active === null ||
      active === doc.body ||
      (card !== null &&
        card.contains(active) &&
        active.hasAttribute('disabled'));
    if (stranded) {
      const target =
        card instanceof HTMLElement ? focusableWithin(card)[0] : undefined;
      (target ?? body).focus({ preventScroll: true });
    }
  }, [busy, primaryDisabled, primary === undefined, loading !== undefined]);
  const subtitle =
    typeLabel !== undefined || publisher !== undefined ? (
      <>
        {typeLabel !== undefined && (
          <span data-testid="share-install-type-label">{typeLabel}</span>
        )}
        {typeLabel !== undefined && publisher !== undefined && ' · '}
        {publisher !== undefined && (
          <span data-testid="share-install-publisher" className="break-words">
            {publisher}
          </span>
        )}
      </>
    ) : undefined;
  return (
    <DialogModal
      title={title}
      subtitle={subtitle}
      titleId={titleId}
      maxWidth="md"
      onClose={busy ? (): void => undefined : onClose}
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      closeButtonDisabled={busy}
      headerSpacing="tight"
      headerBorder={false}
      dataTestId={dataTestId}
      trapFocus
    >
      <div
        ref={bodyRef}
        tabIndex={-1}
        className="flex flex-col gap-3 outline-none"
      >
        {loading}
        {description !== undefined && description !== '' && (
          <p
            data-testid="share-install-description"
            title={description}
            className="line-clamp-3 text-s fg-secondary"
          >
            {description}
          </p>
        )}
        {effect !== undefined && effect !== null && effect !== '' && (
          <p
            data-testid="share-install-effect"
            className="break-words text-s fg-secondary"
          >
            {effect}
          </p>
        )}
        {inputs !== undefined && inputs !== null && (
          <div
            data-testid="share-install-inputs"
            className="flex flex-col gap-2"
          >
            {inputs}
          </div>
        )}
        <div role="status" className="contents">
          {blocker !== undefined && blocker !== null && blocker !== '' && (
            <p
              data-testid="share-install-blocker"
              className="text-s fg-secondary"
            >
              {blocker}
            </p>
          )}
        </div>
        <div role="status" className="contents">
          {status !== undefined && status !== null && status !== '' && (
            <p data-testid={statusTestId} className="text-s fg-secondary">
              {status}
            </p>
          )}
        </div>
        {(primary !== undefined || menu !== undefined) && (
          <div className="flex items-center justify-end gap-2 pt-1">
            {menu}
            {primary !== undefined && (
              <Button
                type="button"
                variant="primary"
                size="lg"
                data-testid={primary.testId ?? 'share-install-primary'}
                disabled={primary.disabled === true}
                loading={primary.busy === true}
                {...(primary.busyLabel !== undefined
                  ? { loadingLabel: primary.busyLabel }
                  : {})}
                {...(primary.spinnerTestId !== undefined
                  ? { spinnerTestId: primary.spinnerTestId }
                  : {})}
                onClick={primary.onClick}
              >
                {primary.label}
              </Button>
            )}
          </div>
        )}
      </div>
    </DialogModal>
  );
}
