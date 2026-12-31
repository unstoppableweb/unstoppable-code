import type { JSX, ReactNode } from 'react';
import { useId } from 'react';
import { Tooltip } from '../primitives/Tooltip';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { CloseIcon as AppCatalogCloseIcon } from '../icons/AppIcons';

export interface ChatTabProps {
  tabIndex?: 0 | -1;
  closeButtonTabIndex?: -1;
  label: string;
  active?: boolean;
  busy?: boolean;
  unread?: boolean;
  onSelect?: () => void;
  staticPlaceholder?: boolean;
  onClose?: () => void;
  closable?: boolean;
  closeDisabled?: boolean;
  closeDisabledReason?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  tooltip?: string;
  readOnly?: boolean;
  maskLabel?: boolean;
  dataTestId?: string;
  dataChatId?: string;
  closeButtonAriaLabel?: string;
  outerRef?: (node: HTMLDivElement | null) => void;
  draggable?: boolean;
  onDragStart?: (event: React.DragEvent<HTMLDivElement>) => void;
  onDragOver?: (event: React.DragEvent<HTMLDivElement>) => void;
  onDragEnd?: (event: React.DragEvent<HTMLDivElement>) => void;
  onContextMenu?: (event: React.MouseEvent<HTMLDivElement>) => void;
  dropBefore?: boolean;
  dropAfter?: boolean;
  dragging?: boolean;
  pinned?: boolean;
  onPointerEnter?: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerLeave?: (event: React.PointerEvent<HTMLDivElement>) => void;
}

export function ChatTab({
  label,
  tabIndex = 0,
  closeButtonTabIndex,
  active = false,
  busy = false,
  unread = false,
  onSelect,
  staticPlaceholder = false,
  onClose,
  closable,
  closeDisabled = false,
  closeDisabledReason,
  leading,
  trailing,
  tooltip,
  readOnly = false,
  maskLabel = false,
  dataTestId,
  dataChatId,
  closeButtonAriaLabel = 'Close tab',
  outerRef,
  draggable,
  onDragStart,
  onDragOver,
  onDragEnd,
  onContextMenu,
  dropBefore,
  dropAfter,
  dragging,
  pinned = false,
  onPointerEnter,
  onPointerLeave,
}: ChatTabProps): JSX.Element {
  const pinnedLabelId = useId();
  const maskPinnedLabel = pinned && maskLabel;
  const isCloseable = !pinned && (closable ?? typeof onClose === 'function');
  const closeTestId = dataTestId ? `${dataTestId}-close` : undefined;
  const closeGlyph = <AppCatalogCloseIcon size="sm" aria-hidden="true" />;
  const disabledCloseButton = (
    <button
      type="button"
      tabIndex={closeButtonTabIndex}
      aria-disabled="true"
      aria-label={closeButtonAriaLabel}
      data-testid={closeTestId}
      data-close-disabled="true"
      onClick={(e): void => {
        e.stopPropagation();
      }}
      className={`focus-ring shrink-0 cursor-not-allowed rounded p-0.5 fg-disabled ${
        closeDisabledReason
          ? ''
          : 'ml-auto opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100'
      }`}
    >
      {closeGlyph}
    </button>
  );
  const activeClasses = active
    ? readOnly
      ? 'bg-muted fg-primary/70'
      : 'bg-muted fg-primary'
    : readOnly
      ? 'fg-secondary hover:bg-subtle hover:fg-primary/60'
      : 'fg-secondary hover:bg-subtle hover:fg-primary/80';

  const labelClass = `${maskLabel ? `${REPLAY_MASK_CLASS} ` : ''}${
    readOnly ? 'truncate fg-secondary' : 'truncate'
  }`;

  return (
    <div
      role={staticPlaceholder ? undefined : 'tab'}
      tabIndex={staticPlaceholder ? undefined : tabIndex}
      aria-selected={staticPlaceholder ? undefined : active}
      aria-label={pinned && !maskPinnedLabel ? (tooltip ?? label) : undefined}
      aria-labelledby={maskPinnedLabel ? pinnedLabelId : undefined}
      data-testid={dataTestId}
      data-chat-id={dataChatId}
      data-pinned={pinned || undefined}
      ref={outerRef}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onContextMenu={onContextMenu}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={onSelect}
      onKeyDown={
        staticPlaceholder
          ? undefined
          : (e): void => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelect?.();
              }
            }
      }
      className={`focus-ring focus-ring-inset group relative flex shrink-0 items-center border-r text-xs transition-opacity ${staticPlaceholder ? '' : 'cursor-pointer'} ${
        pinned
          ? 'justify-center gap-0 px-2.5 py-3'
          : 'max-w-45 gap-1.5 px-3 py-3'
      } ${dragging ? 'opacity-50' : ''} ${activeClasses}`}
      data-unread={unread || undefined}
      data-busy={busy || undefined}
    >
      {dropBefore && (
        <div className="pointer-events-none absolute -left-px top-0 bottom-0 w-0.5 bg-accent" />
      )}
      {dropAfter && (
        <div className="pointer-events-none absolute -right-px top-0 bottom-0 w-0.5 bg-accent" />
      )}
      {active && (
        <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-accent" />
      )}
      {leading}
      {maskPinnedLabel && (
        <span id={pinnedLabelId} className={REPLAY_MASK_CLASS} hidden>
          {tooltip ?? label}
        </span>
      )}
      {!pinned && (
        <span className={labelClass} title={tooltip ?? label}>
          {label}
        </span>
      )}
      {!pinned && trailing}
      {isCloseable &&
        (closeDisabled ? (
          closeDisabledReason ? (
            <Tooltip label={closeDisabledReason} className="ml-auto">
              {disabledCloseButton}
            </Tooltip>
          ) : (
            disabledCloseButton
          )
        ) : (
          <button
            type="button"
            tabIndex={closeButtonTabIndex}
            data-testid={closeTestId}
            onClick={(e): void => {
              e.stopPropagation();
              onClose?.();
            }}
            className="focus-ring relative before:absolute before:inset-0 before:content-[''] pointer-coarse:before:-inset-y-3.25 pointer-coarse:before:-right-3 ml-auto shrink-0 rounded p-0.5 fg-secondary opacity-0 transition-opacity hover:bg-muted hover:fg-primary group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:bg-muted focus-visible:fg-primary focus-visible:opacity-100 pointer-coarse:opacity-100"
            aria-label={closeButtonAriaLabel}
          >
            {closeGlyph}
          </button>
        ))}
    </div>
  );
}
