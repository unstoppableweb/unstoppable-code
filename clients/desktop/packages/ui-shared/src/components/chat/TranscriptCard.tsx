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

export function TranscriptCard({
  children,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'> & {
  readonly children: ReactNode;
}): JSX.Element {
  return (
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
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly detailId?: string;
}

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
  readonly bodyId: string;
  readonly label: string;
  readonly wrapping?: boolean;
}

export function TranscriptCardToggle({
  expanded,
  onToggle,
  bodyId,
  label,
  wrapping = false,
  ...heading
}: TranscriptCardToggleProps): JSX.Element {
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
  readonly label: string;
  readonly end?: ReactNode;
  readonly children: ReactNode;
}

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
