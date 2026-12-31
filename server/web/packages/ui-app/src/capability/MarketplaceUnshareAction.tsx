import type { MarketplaceShareLinkKind } from '@canopy/protocol/marketplace';
import {
  useCallback,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import type { DetailMoreMenuItem } from '@canopy/ui-shared/components/DetailMoreMenu';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { ConfirmDialog } from '@canopy/ui-shared/primitives/ConfirmDialog';
import { Tooltip } from '@canopy/ui-shared/primitives/Tooltip';
import { UnshareIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  MARKETPLACE_UNSHARE_BUSY_LABEL,
  MARKETPLACE_UNSHARE_LABEL,
  MarketplaceUnshareError,
  marketplaceUnshareErrorMessage,
  marketplaceUnshareMessage,
} from '@canopy/ui-shared/lib/marketplace-unshare';

export interface MarketplaceUnshareActionProps {
  readonly kind: MarketplaceShareLinkKind;
  readonly name: string;
  readonly ownerName?: string | null;
  readonly onUnshare: () => Promise<void>;
  readonly onUnshared: () => void;
  readonly dataTestId?: string;
  readonly iconOnly?: boolean;
  readonly renderTrigger?: (unshare: MarketplaceUnshare) => ReactNode;
}

export type UseMarketplaceUnshareOptions = Omit<
  MarketplaceUnshareActionProps,
  'dataTestId'
> & {
  readonly dataTestId?: string;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
};

export interface MarketplaceUnshare {
  readonly open: () => void;
  readonly disabled: boolean;
  readonly item: DetailMoreMenuItem;
  readonly dialog: ReactNode;
}

export function useMarketplaceUnshare({
  kind,
  name,
  ownerName,
  onUnshare,
  onUnshared,
  dataTestId = 'marketplace-unshare',
  restoreFocusRef,
}: UseMarketplaceUnshareOptions): MarketplaceUnshare {
  const [isOpen, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{
    readonly message: string;
    readonly refused: boolean;
    readonly alreadyReported: boolean;
  } | null>(null);
  const [completed, setCompleted] = useState(false);
  const inFlight = useRef(false);

  const open = useCallback((): void => setOpen(true), []);
  const close = useCallback((): void => {
    if (inFlight.current) return;
    setOpen(false);
    setError(null);
  }, []);

  const confirm = useCallback((): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    onUnshare().then(
      () => {
        setCompleted(true);
        inFlight.current = false;
        setPending(false);
        setOpen(false);
        try {
          onUnshared();
        } catch {}
      },
      (reason: unknown) => {
        inFlight.current = false;
        setPending(false);
        const failure =
          reason instanceof MarketplaceUnshareError ? reason.reason : 'unknown';
        setError({
          message: marketplaceUnshareErrorMessage(kind, failure),
          refused: failure !== 'unknown',
          alreadyReported:
            reason instanceof MarketplaceUnshareError && reason.alreadyReported,
        });
      },
    );
  }, [kind, onUnshare, onUnshared]);

  const disabled = pending || completed;
  return {
    open,
    disabled,
    item: {
      id: 'unshare',
      label: MARKETPLACE_UNSHARE_LABEL,
      testId: dataTestId,
      onSelect: open,
      disabled,
      destructive: true,
      icon: <UnshareIcon size="sm" aria-hidden />,
    },
    dialog: isOpen ? (
      <ConfirmDialog
        title={
          <>
            Unshare “<span className={REPLAY_MASK_CLASS}>{name}</span>”?
          </>
        }
        message={marketplaceUnshareMessage(kind, ownerName)}
        confirmLabel={MARKETPLACE_UNSHARE_LABEL}
        busyLabel={MARKETPLACE_UNSHARE_BUSY_LABEL}
        busy={pending}
        {...(error?.refused || error?.alreadyReported
          ? {
              errorMessage: error.message,
              errorRecordingDisabled: true as const,
            }
          : {
              errorMessage: error?.message ?? null,
              errorSource: 'marketplace-unshare',
            })}
        destructive
        restoreFocusRef={restoreFocusRef}
        onConfirm={confirm}
        onCancel={close}
        dataTestId={`${dataTestId}-dialog`}
        confirmTestId={`${dataTestId}-confirm`}
        cancelTestId={`${dataTestId}-cancel`}
      />
    ) : null,
  };
}

export function MarketplaceUnshareAction({
  dataTestId = 'marketplace-unshare',
  iconOnly = false,
  renderTrigger,
  ...options
}: MarketplaceUnshareActionProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const unshare = useMarketplaceUnshare({
    ...options,
    dataTestId,
    restoreFocusRef: triggerRef,
  });
  return (
    <>
      {renderTrigger ? (
        renderTrigger(unshare)
      ) : iconOnly ? (
        <Tooltip label={MARKETPLACE_UNSHARE_LABEL}>
          <Button
            ref={triggerRef}
            iconOnly
            size="sm"
            variant="ghost"
            aria-label={MARKETPLACE_UNSHARE_LABEL}
            onClick={unshare.open}
            disabled={unshare.disabled}
            data-testid={dataTestId}
          >
            <UnshareIcon size={16} aria-hidden />
          </Button>
        </Tooltip>
      ) : (
        <Button
          ref={triggerRef}
          type="button"
          size="compact"
          onClick={unshare.open}
          disabled={unshare.disabled}
          data-testid={dataTestId}
        >
          <UnshareIcon size="sm" aria-hidden />
          {MARKETPLACE_UNSHARE_LABEL}
        </Button>
      )}
      {unshare.dialog}
    </>
  );
}
