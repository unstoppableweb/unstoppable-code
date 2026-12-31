import {
  useEffect,
  useId,
  useState,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import { ChevronRightIcon } from '../../icons';
import { DisclosureToggle } from '../../primitives/Disclosure';
import {
  TRANSCRIPT_CARD_CLASS,
  TRANSCRIPT_CARD_TILE_CLASS,
} from './transcript-card';

/**
 * A settled card in the chat transcript, drawn like the changed-files card:
 * full column width, the page fill inside the house hairline, the 16px
 * corner. Lay the content out with {@link TranscriptCardHeader} and
 * {@link TranscriptCardHeading}, or {@link TranscriptCardFold} for a card
 * whose body opens from its title row.
 */
export function TranscriptCard({
  children,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'> & {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    // `data-transcript-card` lets a transcript's shrink-to-fit message
    // column take the full width when it holds a card.
    <div
      {...rest}
      data-transcript-card=""
      className={`flex flex-col text-s ${TRANSCRIPT_CARD_CLASS}`}
    >
      {children}
    </div>
  );
}

export interface TranscriptCardHeadingProps {
  /** The card's glyph, drawn at 16px in the 36px tile. */
  readonly icon: ReactNode;
  readonly title: ReactNode;
  /** The quiet line under the title. */
  readonly detail?: ReactNode;
  /** The detail line's id, so a toggle can name it as its description. */
  readonly detailId?: string;
}

/**
 * The 36px tile, then the title over its quiet detail line: text on the
 * column's 60px line, as the changed-files card's title. Place it in a row.
 */
export function TranscriptCardHeading({
  icon,
  title,
  detail,
  detailId,
}: TranscriptCardHeadingProps): JSX.Element {
  return (
    <>
      <span aria-hidden="true" className={TRANSCRIPT_CARD_TILE_CLASS}>
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col justify-center gap-1">
        <span className="truncate fg-primary">{title}</span>
        {detail ? (
          <span id={detailId} className="truncate text-2xs fg-tertiary">
            {detail}
          </span>
        ) : null}
      </span>
    </>
  );
}

/** A transcript card's title row that does not open anything: 12px inset. */
export function TranscriptCardHeader({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
      {children}
    </div>
  );
}

/**
 * Whether a card's title row shows its hover fill. Embedded browsers may keep
 * CSS :hover after the pointer leaves the window, so the fill follows the
 * pointer events and clears on blur, leaving the window and hiding; the
 * listeners exist only while the row is hovered.
 */
export function useTranscriptCardHover(): readonly [
  boolean,
  (hovered: boolean) => void,
] {
  const [hovered, setHovered] = useState(false);
  useEffect(() => {
    if (!hovered) return;
    const clearHover = (): void => setHovered(false);
    const clearOutsideHover = (event: MouseEvent): void => {
      if (event.relatedTarget === null) clearHover();
    };
    window.addEventListener('blur', clearHover);
    window.addEventListener('mouseout', clearOutsideHover);
    document.addEventListener('visibilitychange', clearHover);
    return (): void => {
      window.removeEventListener('blur', clearHover);
      window.removeEventListener('mouseout', clearOutsideHover);
      document.removeEventListener('visibilitychange', clearHover);
    };
  }, [hovered]);
  return [hovered, setHovered];
}

export interface TranscriptCardToggleProps extends TranscriptCardHeadingProps {
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** The body's id. */
  readonly bodyId: string;
  /** Names the toggle for assistive tech, e.g. "Expand workflow run". */
  readonly label: string;
  /** Below 32rem the row gives its actions a line of their own. */
  readonly wrapping?: boolean;
}

/**
 * A card's title row as its toggle: the heading, with the step rows' one
 * chevron at the end, right when closed and turned down open.
 */
export function TranscriptCardToggle({
  expanded,
  onToggle,
  bodyId,
  label,
  wrapping = false,
  ...heading
}: TranscriptCardToggleProps): JSX.Element {
  // The label names the toggle; the visible detail line describes it.
  const detailId = useId();
  return (
    <DisclosureToggle
      variant={wrapping ? 'summary-wrapping' : 'summary'}
      open={expanded}
      bodyId={bodyId}
      onClick={onToggle}
      aria-label={label}
      aria-describedby={heading.detail ? detailId : undefined}
    >
      <TranscriptCardHeading {...heading} detailId={detailId} />
      <span
        aria-hidden="true"
        className={`absolute right-1 top-3 flex size-7 shrink-0 items-center justify-center fg-tertiary transition-transform [&_svg]:size-3.5${expanded ? ' rotate-90' : ''}`}
      >
        <ChevronRightIcon />
      </span>
    </DisclosureToggle>
  );
}

export interface TranscriptCardFoldProps extends TranscriptCardHeadingProps {
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** Names the toggle for assistive tech, e.g. "Expand workflow run". */
  readonly label: string;
  /** Passive status at the end of the title row, before the chevron. */
  readonly end?: ReactNode;
  /** The body under the title row's hairline, mounted while expanded. */
  readonly children: ReactNode;
}

/**
 * The changed-files card's title row and body: the row is the toggle, its
 * hover fill 4px inside the card, and the body opens under a hairline.
 */
export function TranscriptCardFold({
  expanded,
  onToggle,
  label,
  end,
  children,
  ...heading
}: TranscriptCardFoldProps): JSX.Element {
  const bodyId = useId();
  const [hovered, setHovered] = useTranscriptCardHover();
  return (
    <>
      <div className="p-1">
        <div
          onPointerEnter={(event): void => {
            if (event.pointerType !== 'touch') setHovered(true);
          }}
          onPointerLeave={(): void => setHovered(false)}
          onPointerCancel={(): void => setHovered(false)}
          className={`relative flex items-center gap-3 rounded-lg pr-8${hovered ? ' bg-subtle' : ''}`}
        >
          <TranscriptCardToggle
            {...heading}
            expanded={expanded}
            onToggle={onToggle}
            bodyId={bodyId}
            label={label}
          />
          {end !== undefined ? (
            // Passive status: clicks fall through to the toggle under it.
            <span className="pointer-events-none relative flex shrink-0 items-center gap-2 text-2xs fg-secondary">
              {end}
            </span>
          ) : null}
        </div>
      </div>
      <div
        id={bodyId}
        hidden={!expanded}
        className={expanded ? 'border-t' : 'hidden'}
      >
        {expanded ? children : null}
      </div>
    </>
  );
}
