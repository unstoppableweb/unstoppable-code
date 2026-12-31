import {
  CHAT_META_TEXT_CLASS,
  STEP_ROW_TEXT_CLASS,
} from '../../primitives/control-button-shared';
export {
  CHAT_META_TEXT_CLASS,
  STEP_ROW_TEXT_CLASS,
} from '../../primitives/control-button-shared';
import { ControlButton } from '../../primitives/Button';
import { useContinuousMotion } from '../../lib/continuous-motion';
import {
  Children,
  Fragment,
  cloneElement,
  forwardRef,
  isValidElement,
  useMemo,
  type CSSProperties,
  type JSX,
  type MouseEventHandler,
  type ReactNode,
} from 'react';
import { ChevronRightIcon } from '../../icons';
import { StepBadgeLine, StepTenseProvider, useStepBadges } from '../chat-look';
import { revealDisclosure } from './reveal-disclosure';
import { ShimmerCopies } from './ShimmerCopies';

export interface StepRowProps {
  icon?: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
  readonly prioritizeDetail?: boolean;
  running?: boolean;
  reveal?: { readonly key: string; readonly from?: ReactNode };
  failed?: boolean;
  status?: ReactNode;
  expandable?: boolean;
  isOpen?: boolean;
  onToggle?: MouseEventHandler<HTMLButtonElement>;
  revealScope?: 'local' | 'turn';
  ariaLabel?: string;
  dataTestId?: string;
  extent?: 'content' | 'fill' | 'remaining';
  trailing?: ReactNode;
  chevronAtRest?: boolean;
  stretched?: boolean;
  step?: boolean;
  quiet?: boolean;
  meta?: boolean;
}

export const STEP_ROW_DETAIL_INK_CLASS = 'fg-tertiary';

const SHIMMER_CYCLE_MS = 2400;

export type ShimmerStyle = CSSProperties & {
  '--canopy-shimmer-delay'?: string;
};

export function useShimmerPhase(running: boolean): ShimmerStyle | undefined {
  return useMemo(() => {
    if (!running || typeof performance === 'undefined') return undefined;
    const elapsed = Math.round(performance.now() % SHIMMER_CYCLE_MS);
    return { '--canopy-shimmer-delay': `-${String(elapsed)}ms` };
  }, [running]);
}

const BADGE_LINE_CLASS =
  'flex min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap';
const BADGE_STATUS_LINE_CLASS =
  'grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-1 overflow-hidden whitespace-nowrap';

function truncatingWords(label: ReactNode): ReactNode {
  if (
    isValidElement<{ children?: ReactNode }>(label) &&
    label.type === StepTenseProvider
  ) {
    return cloneElement(
      label,
      undefined,
      truncatingWords(label.props.children),
    );
  }
  if (
    isValidElement<{ children?: ReactNode; className?: string }>(label) &&
    label.type === 'span'
  ) {
    const { className } = label.props;
    return cloneElement(
      label,
      {
        className:
          className === undefined
            ? BADGE_LINE_CLASS
            : `${className} ${BADGE_LINE_CLASS}`,
      },
      truncatingWords(label.props.children),
    );
  }
  const parts =
    isValidElement<{ children?: ReactNode }>(label) && label.type === Fragment
      ? label.props.children
      : label;
  return Children.map(parts, (part) => {
    if (
      isValidElement(part) &&
      (part.type === Fragment || part.type === StepTenseProvider)
    ) {
      return truncatingWords(part);
    }
    if (typeof part !== 'string' && typeof part !== 'number') return part;
    if (String(part).trim() === '') return part;
    return <span className="max-w-full flex-shrink-0 truncate">{part}</span>;
  });
}

export const StepRow = forwardRef<HTMLButtonElement, StepRowProps>(
  function StepRow(
    {
      icon,
      label,
      detail,
      prioritizeDetail = false,
      running = false,
      reveal,
      failed = false,
      status,
      expandable = false,
      isOpen = false,
      onToggle,
      revealScope = 'local',
      ariaLabel,
      dataTestId,
      extent = 'content',
      trailing,
      chevronAtRest = false,
      stretched = false,
      step = false,
      quiet = false,
      meta = false,
    },
    ref,
  ): JSX.Element {
    const shimmerStyle = useShimmerPhase(running && !reveal);
    const motionRef = useContinuousMotion<HTMLSpanElement>(running);

    const badges = useStepBadges() && step;
    const statusLine = badges && prioritizeDetail && detail != null;
    const wordsContent = (
      <>
        {badges ? (
          <StepBadgeLine>
            {statusLine ? (
              <span className={BADGE_LINE_CLASS}>{truncatingWords(label)}</span>
            ) : (
              truncatingWords(label)
            )}
          </StepBadgeLine>
        ) : (
          label
        )}
        {detail != null && (
          <span
            className={
              badges
                ? `min-w-0 truncate ${STEP_ROW_DETAIL_INK_CLASS}`
                : `pl-1.5 ${STEP_ROW_DETAIL_INK_CLASS}`
            }
          >
            {detail}
          </span>
        )}
      </>
    );
    const metaText = quiet || meta;
    const words = (
      <span
        className={`${
          badges
            ? statusLine
              ? BADGE_STATUS_LINE_CLASS
              : BADGE_LINE_CLASS
            : 'min-w-0 truncate'
        }${running ? ` canopy-text-shimmer-strong${metaText ? ' canopy-text-shimmer-meta' : ''}` : ''}`}
        ref={motionRef}
        style={shimmerStyle}
        data-step-row-words=""
      >
        {wordsContent}
        {running && (
          <ShimmerCopies key={reveal?.key} departing={reveal?.from}>
            {wordsContent}
          </ShimmerCopies>
        )}
      </span>
    );
    const content = (
      <>
        {icon != null && (
          <span
            className={`flex size-4 flex-shrink-0 items-center justify-center ${metaText ? 'fg-tertiary [&_svg]:size-3.5' : 'fg-secondary [&_svg]:size-4'}`}
            aria-hidden="true"
          >
            {icon}
          </span>
        )}
        {words}
        {status != null ? (
          <span
            className={`max-w-2/3 shrink-0 whitespace-normal text-pretty ${STEP_ROW_DETAIL_INK_CLASS}`}
          >
            {status}
          </span>
        ) : (
          failed && (
            <span
              className={`flex-shrink-0 ${STEP_ROW_DETAIL_INK_CLASS}`}
              data-testid="tool-call-failed"
            >
              Failed
            </span>
          )
        )}
        {expandable && (
          <span
            className={`-ml-1 flex h-5 flex-shrink-0 items-center fg-tertiary transition-[opacity,transform] [&_svg]:size-3.5 ${
              isOpen
                ? 'rotate-90 opacity-100'
                : chevronAtRest
                  ? 'opacity-100'
                  : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 pointer-coarse:opacity-100'
            }`}
            aria-hidden="true"
          >
            <ChevronRightIcon />
          </span>
        )}
        {trailing}
      </>
    );
    const extentClass = { content: '', fill: 'w-full', remaining: 'flex-1' }[
      extent
    ];
    const rowClass = `group ${metaText ? CHAT_META_TEXT_CLASS : STEP_ROW_TEXT_CLASS} flex min-w-0 max-w-full items-center gap-2 ${quiet ? 'py-0.5' : `py-1${icon != null ? ' min-h-8' : ''}`} text-left${extentClass === '' ? '' : ` ${extentClass}`}`;
    if (!expandable) {
      return (
        <div className={rowClass} data-testid={dataTestId} data-step-row="">
          {content}
        </div>
      );
    }
    return (
      <ControlButton
        ref={ref}
        type="button"
        onClick={(event) => {
          if (!isOpen && event.detail > 0)
            revealDisclosure(event.currentTarget, revealScope);
          onToggle?.(event);
        }}
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        data-testid={dataTestId}
        data-step-row=""
        presentation="step-row-toggle"
        appearance={{
          hasIcon: icon != null,
          stretched: !!stretched,
          extent,
          quiet,
          meta,
        }}
      >
        {content}
      </ControlButton>
    );
  },
);

export const STEP_ROW_BODY_CLASS = 'pb-1 pl-6 text-s';

export const STEP_GROUP_BODY_CLASS = 'flex flex-col';

export const STEP_GROUP_NESTED_BODY_CLASS = `${STEP_GROUP_BODY_CLASS} pl-6`;
export const STEP_GROUP_INSET_NESTED_BODY_CLASS = `${STEP_GROUP_BODY_CLASS} pl-9 pr-3`;
