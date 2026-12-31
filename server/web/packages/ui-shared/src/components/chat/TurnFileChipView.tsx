import { ControlButton } from '../../primitives/Button';
import { memo, useId, useRef, type JSX, type Ref } from 'react';
import { FolderIcon } from '../../icons/AppIcons';
import { FileTypeIcon } from '../../icons/FileTypeIcon';
import { TitlebarIconButton } from '../TitlebarIconButton';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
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
  readonly label: string;
  readonly tooltip: string;
  readonly actionLabel?: string;
  readonly onReveal: () => void;
}
export interface TurnFileChipViewProps {
  readonly filename: string;
  readonly change?: 'updated';
  readonly opening?: boolean;
  readonly status?: string;
  readonly location?: string;
  readonly onOpen: () => void;
  readonly reveal?: TurnFileChipReveal;
  readonly presentation?: 'row' | 'summary';
  readonly share?: {
    readonly state: ShareActionState;
    readonly ariaLabel: string;
    readonly onShare: (anchor: HTMLButtonElement | null) => void;
  };
  readonly shareReserved?: boolean;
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

export const TurnFileChipView = memo(function TurnFileChipView({
  filename,
  change,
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
  const shownLocation = hostStatus ? undefined : location;
  const status = hostStatus ?? '';
  const shareSlotShown = (share !== undefined || shareReserved) && !hostStatus;
  const revealShown = reveal !== undefined;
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
      className={
        presentation === 'summary'
          ? '@container/turn-file group/turn-file flex min-w-0 flex-1 cursor-default select-none items-center gap-3 text-s'
          : `@container/turn-file group/turn-file relative cursor-default select-none ${TURN_FILE_ROW_CLASS_NAME}`
      }
    >
      <ControlButton
        type="button"
        data-testid="turn-file-chip-open"
        onClick={opening ? undefined : onOpen}
        aria-label={`Open ${filename}`}
        aria-busy={opening}
        aria-disabled={opening}
        {...(describedBy ? { 'aria-describedby': describedBy } : {})}
        presentation="turn-file-chip"
        appearance={{
          presentation: presentation === 'summary' ? 'summary' : 'detail',
        }}
      >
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
