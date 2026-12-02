import { ControlButton } from '../../primitives/Button';
import { memo, useId, useRef, type JSX, type Ref } from 'react';
import { FolderIcon } from '../../icons/AppIcons';
import { FileTypeIcon } from '../../icons/FileTypeIcon';
import { TitlebarIconButton } from '../TitlebarIconButton';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { TOOL_APPROVAL_WAITING_LABEL } from './tool-approval-wait';
import { TURN_FILE_ROW_CLASS_NAME } from './turn-file-styles';
import {
  InlineShareActionSpace,
  ShareActionButton,
  type ShareActionState,
} from '../ShareActionButton';

const filenameSegments = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

export interface TurnFileChipReveal {
  /** Accessible name naming the file, such as "Show report.csv in Finder". */
  readonly label: string;
  readonly tooltip: string;
  /** Host-local file-manager name, such as "Open in Finder". */
  readonly actionLabel?: string;
  readonly onReveal: () => void;
}
export interface TurnFileChipViewProps {
  readonly filename: string;
  readonly change?: 'updated';
  /** The change is still in flight: shown, not openable. */
  readonly pending?: boolean;
  /** A pending change held for the person's approval, not yet running. */
  readonly waiting?: boolean;
  readonly opening?: boolean;
  /** Host status (opening, an error); a pending chip says its own otherwise. */
  readonly status?: string;
  readonly location?: string;
  readonly onOpen: () => void;
  readonly reveal?: TurnFileChipReveal;
  /** Header content for a one-file summary, without the list row's insets. */
  readonly presentation?: 'row' | 'summary';
  /**
   * The file's Share button (CAN-8222): the state's glyph and `Share`, with
   * who can open its artifact in the tooltip (CAN-8230). Absent while
   * unknown or where the host can't share files. Hosts give it only to a
   * card that is about this one file, never to a row in a card with several
   * files (CAN-8327).
   */
  readonly share?: {
    readonly state: ShareActionState;
    /** Accessible name, e.g. `Share report.html`. */
    readonly ariaLabel: string;
    /** Opens the share panel, anchored to the Share button when given. */
    readonly onShare: (anchor: HTMLButtonElement | null) => void;
  };
  /**
   * The host can share this file but doesn't know its state yet: the Share
   * button's space is kept empty, so the state arriving while the chat
   * scrolls doesn't move the row (CAN-8327). `share` wins once given.
   */
  readonly shareReserved?: boolean;
  /** The chip's element, for a host that reads its state near the viewport. */
  readonly elementRef?: Ref<HTMLDivElement>;
}

function FileReveal({
  reveal,
  describedBy,
}: {
  reveal: TurnFileChipReveal;
  describedBy: string;
}): JSX.Element {
  return (
    <TitlebarIconButton
      icon={FolderIcon}
      foreground="top-bar"
      coarsePointerTarget
      data-testid="turn-file-chip-reveal"
      onClick={reveal.onReveal}
      aria-label={reveal.label}
      aria-describedby={describedBy || undefined}
      tooltipLabel={reveal.tooltip}
    />
  );
}

function FileLabel({
  filename,
  icon,
}: {
  filename: string;
  icon: boolean;
}): JSX.Element {
  const characters = Array.from(
    filenameSegments.segment(filename),
    ({ segment }) => segment,
  );
  const middle = Math.ceil(characters.length / 2);
  return (
    <span className="flex w-full min-w-0 items-center gap-3">
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {/* The type comes from the name, so replay blocks it as the name is masked. */}
        {icon && (
          <FileTypeIcon filename={filename} className={REPLAY_BLOCK_CLASS} />
        )}
        <span className={`${REPLAY_MASK_CLASS} flex min-w-0 fg-primary`}>
          <span className="min-w-0 truncate whitespace-pre">
            {characters.slice(0, middle).join('')}
          </span>
          <span className="flex min-w-0 shrink justify-end overflow-hidden">
            <span className="whitespace-pre">
              {characters.slice(middle).join('')}
            </span>
          </span>
        </span>
      </span>
    </span>
  );
}

/** What a pending chip says: "Creating…", "Updating…" or "Waiting for approval". */
export function turnFilePendingStatus(
  change: 'updated' | undefined,
  waiting: boolean,
): string {
  if (waiting) return TOOL_APPROVAL_WAITING_LABEL;
  return change === 'updated' ? 'Updating…' : 'Creating…';
}

/** Separate preview/reveal controls preserve each host's routing and focus. */
export const TurnFileChipView = memo(function TurnFileChipView({
  filename,
  change,
  pending = false,
  waiting = false,
  opening = false,
  status: hostStatus,
  location,
  onOpen,
  reveal,
  presentation = 'row',
  share,
  shareReserved = false,
  elementRef,
}: TurnFileChipViewProps): JSX.Element {
  const id = useId();
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  const locationId = `${id}-location`;
  const statusId = `${id}-status`;
  const shownLocation = pending || hostStatus ? undefined : location;
  const isWaiting = pending && waiting;
  const status = isWaiting
    ? TOOL_APPROVAL_WAITING_LABEL
    : hostStatus || (pending ? turnFilePendingStatus(change, false) : '');
  // A waiting chip is not working on anything yet, so it is never busy.
  const busy = !isWaiting && (opening || pending);
  const disabled = opening || pending;
  const shareSlotShown =
    (share !== undefined || shareReserved) && !pending && !hostStatus;
  const revealShown = reveal !== undefined && !pending;
  const describedBy = [
    shownLocation ? locationId : undefined,
    status ? statusId : undefined,
  ]
    .filter((value) => value !== undefined)
    .join(' ');
  return (
    <div
      ref={elementRef}
      data-testid="turn-file-chip"
      data-file-change={change ?? 'created'}
      data-file-approval={isWaiting ? 'waiting' : undefined}
      className={
        presentation === 'summary'
          ? '@container/turn-file group/turn-file flex min-w-0 flex-1 cursor-default select-none items-center gap-3 text-s'
          : `@container/turn-file group/turn-file relative cursor-default select-none ${TURN_FILE_ROW_CLASS_NAME}`
      }
    >
      <ControlButton
        type="button"
        data-testid="turn-file-chip-open"
        onClick={disabled ? undefined : onOpen}
        aria-label={
          isWaiting
            ? `${filename}, ${TOOL_APPROVAL_WAITING_LABEL.toLowerCase()}`
            : pending
              ? `${change === 'updated' ? 'Updating' : 'Creating'} ${filename}`
              : `Open ${filename}`
        }
        aria-busy={busy}
        aria-disabled={disabled}
        {...(describedBy ? { 'aria-describedby': describedBy } : {})}
        presentation="turn-file-chip"
        appearance={{
          presentation: presentation === 'summary' ? 'summary' : 'detail',
        }}
      >
        {/* A one-file summary shows the type in the card's tile instead. */}
        <FileLabel filename={filename} icon={presentation !== 'summary'} />
      </ControlButton>
      {status && (
        <span
          id={statusId}
          role="status"
          data-testid="turn-file-chip-status"
          className="relative z-10 block min-w-0 max-w-2/5 shrink-0 truncate whitespace-nowrap text-xs fg-tertiary"
        >
          {status}
        </span>
      )}
      {shownLocation && (
        <span
          id={locationId}
          data-testid="turn-file-chip-location"
          className={`${REPLAY_MASK_CLASS} relative z-10 block min-w-0 max-w-2/5 shrink-0 truncate text-xs fg-secondary`}
        >
          {shownLocation}
        </span>
      )}
      {/* The row's actions sit together at its end, above the open button,
          never inside it: each is its own tab stop and never opens the file. */}
      {(shareSlotShown || revealShown) && (
        <span className="relative z-10 ml-auto flex min-w-0 max-w-1/2 shrink-0 items-center gap-1">
          {shareSlotShown && (
            <span className="flex min-w-0">
              {share === undefined ? (
                <InlineShareActionSpace dataTestId="turn-file-chip-share-space" />
              ) : (
                <ShareActionButton
                  placement="inline"
                  ariaLabel={share.ariaLabel}
                  shareState={share.state}
                  buttonRef={shareButtonRef}
                  dataTestId="turn-file-chip-share-state"
                  onClick={(): void => share.onShare(shareButtonRef.current)}
                />
              )}
            </span>
          )}
          {revealShown && (
            <span
              className={`inline-flex shrink-0 p-1 ${presentation === 'summary' ? '' : '-mr-2'}`}
            >
              <FileReveal reveal={reveal} describedBy={describedBy} />
            </span>
          )}
        </span>
      )}
    </div>
  );
});
