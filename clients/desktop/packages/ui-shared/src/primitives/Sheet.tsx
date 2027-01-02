import { useRef, type HTMLAttributes, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useBackdropDismiss, useModalFocusTrap } from './DialogModal';
import { OverlayScrollArea } from './OverlayScrollArea';
import { useOverlayEscape } from './useOverlayEscape';
import { ComposerNoticeOverlayBoundary } from './composer-notice-slot';

interface SheetProps {
  side: 'left' | 'right';
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  children: ReactNode;
  widthClassName?: string;
  className?: string;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  dataTestId?: string;
}

export function Sheet({
  side,
  open,
  onClose,
  ariaLabel,
  children,
  widthClassName = 'w-[85vw] max-w-sm',
  className = '',
  closeOnBackdrop = true,
  closeOnEscape = closeOnBackdrop,
  dataTestId,
}: SheetProps): JSX.Element {
  useOverlayEscape(open, (): void => {
    if (closeOnEscape) onClose();
  });
  const panelRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(panelRef, {
    enabled: open,
    focusSurface: true,
    initialFocusRef: undefined,
    restoreFocusRef: undefined,
    restoreFocusWhen: undefined,
    containment: 'window',
    ownerDocument: undefined,
  });
  const backdropDismiss = useBackdropDismiss(
    closeOnBackdrop ? onClose : undefined,
  );

  if (!open) return <></>;

  const isLeft = side === 'left';
  const justifyClass = isLeft ? 'justify-start' : 'justify-end';
  const panelAnimation = isLeft
    ? 'animate-slide-in-left'
    : 'animate-slide-in-right';
  const edgeClass = isLeft ? 'rounded-r-2xl' : 'rounded-l-2xl';
  const overlay = (
    <div
      data-canopy-browser-native-overlay="true"
      className={`fixed inset-0 z-drawer flex ${justifyClass} bg-overlay-scrim animate-fade-in`}
      {...backdropDismiss}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        data-testid={dataTestId}
        className={`${panelAnimation} ${widthClassName} ${edgeClass} flex h-full flex-col overflow-hidden bg-base shadow-xl outline-none ${className}`}
        onClick={(e) => e.stopPropagation()}
      >
        <OverlayScrollArea
          className="flex-1"
          viewportClassName={
            isLeft
              ? 'flex flex-col overscroll-contain pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]'
              : 'flex flex-col overscroll-contain pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pr-[env(safe-area-inset-right)]'
          }
          contentClassName="contents"
          keyboardScrollLabel={ariaLabel}
          thumbEndInset={16}
        >
          {children}
        </OverlayScrollArea>
      </div>
    </div>
  );

  const targetDocument = typeof document !== 'undefined' ? document : undefined;
  const bounded = (
    <ComposerNoticeOverlayBoundary>{overlay}</ComposerNoticeOverlayBoundary>
  );
  return targetDocument?.body
    ? createPortal(bounded, targetDocument.body)
    : bounded;
}

export type PaneSheetPlacement = 'bottom' | 'top-end' | 'window-top';

const PANE_SHEET_PLACEMENT_CLASS: Record<PaneSheetPlacement, string> = {
  bottom: 'absolute bottom-3 right-3 z-20 max-h-3/5',
  'top-end': 'absolute right-2 top-2 z-20 max-w-[calc(100%-1rem)]',
  'window-top':
    'electron-no-drag fixed left-1/2 top-3 z-drawer w-max min-w-[min(28rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] -translate-x-1/2',
};

interface PaneSheetProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'className' | 'style' | 'role' | 'children'
> {
  readonly placement: PaneSheetPlacement;
  readonly start?: 'edge' | 'controls';
  readonly width?: 'pane' | 'search';
  readonly padding?: 'toolbar' | 'controls' | 'readout';
  readonly role?: 'search' | 'complementary';
  readonly portalContainer?: HTMLElement | null;
  readonly 'data-testid'?: string;
  readonly children: ReactNode;
}

const PANE_SHEET_PADDING_CLASS = {
  toolbar: 'p-1.5',
  controls: 'p-2',
  readout: 'p-3',
} as const;

const PANE_SHEET_RADIUS_CLASS = {
  toolbar: 'rounded-xl',
  controls: 'rounded-[calc(var(--radius-row)+0.5rem)]',
  readout: 'rounded-lg',
} as const;

export function PaneSheet({
  placement,
  start = 'edge',
  width = 'pane',
  padding = 'readout',
  role = 'complementary',
  portalContainer,
  children,
  ...rest
}: PaneSheetProps): JSX.Element {
  const startClass =
    placement === 'bottom' ? (start === 'controls' ? 'left-14' : 'left-3') : '';
  const sheet = (
    <div
      {...rest}
      role={role}
      className={`flex min-w-0 flex-col overflow-hidden ${PANE_SHEET_RADIUS_CLASS[padding]} bg-quaternary fg-primary shadow-xl ${
        PANE_SHEET_PLACEMENT_CLASS[placement]
      } ${startClass} ${width === 'search' ? 'w-90' : ''}`}
    >
      <OverlayScrollArea thumbEndInset={12}>
        <div
          className={`flex min-w-0 flex-col ${PANE_SHEET_PADDING_CLASS[padding]}`}
        >
          {children}
        </div>
      </OverlayScrollArea>
    </div>
  );
  const bounded = (
    <ComposerNoticeOverlayBoundary>{sheet}</ComposerNoticeOverlayBoundary>
  );
  if (placement !== 'window-top') return bounded;
  const container =
    portalContainer ?? (typeof document === 'undefined' ? null : document.body);
  return container ? createPortal(bounded, container) : bounded;
}
