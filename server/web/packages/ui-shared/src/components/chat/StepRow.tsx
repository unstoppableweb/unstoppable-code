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

/**
 * The clean chat look's one row for every agent step: tool calls, step
 * groups, thinking, helper agents, a finished turn's summary and its changed
 * files. Quiet and text-first, after the ChatGPT / Claude Code / OpenCode
 * transcripts:
 *
 * - the icon is the text's size and color, so it reads as part of the line;
 * - the label is secondary ink, details tertiary ink, both in the row's font;
 * - work in progress shimmers its words instead of showing a spinner, a
 *   primary-ink band over words drawn a step lighter, so it reads at a glance
 *   in light and dark;
 * - icons are 16px at the default stroke, on the text's line;
 * - a chevron after the words appears on hover and turns down while open;
 * - truncate the label first. Long statuses can wrap in narrow columns.
 *
 * No color at all: a failure is said in words, by the label itself
 * ("Couldn't run …") or by "Failed" after it. Any other state ("Blocked by
 * …", "Interrupted", "Waiting for approval") takes that same slot after the
 * words, in the detail's ink.
 */
export interface StepRowProps {
  /** The step's kind, drawn at the text's size and in its color. */
  icon?: ReactNode;
  /** What happened, in plain words ("Ran 2 commands", "Read file.ts"). */
  label: ReactNode;
  /** Extra detail in a lighter ink (a command, a description). */
  detail?: ReactNode;
  /** Reserve room for status text; free-form previews keep normal truncation. */
  readonly prioritizeDetail?: boolean;
  /** Shimmer the words while the step is still running. */
  running?: boolean;
  /** Crossfade from the last live label without replacing the toggle. */
  reveal?: { readonly key: string; readonly from?: ReactNode };
  /** Name a failure after the words, for labels that don't say it. */
  failed?: boolean;
  /**
   * The step's state in words, after the words where "Failed" sits
   * ("Blocked by safety rule", "Interrupted"). Replaces "Failed".
   */
  status?: ReactNode;
  /** Whether the row opens; draws the chevron and makes it a button. */
  expandable?: boolean;
  isOpen?: boolean;
  onToggle?: MouseEventHandler<HTMLButtonElement>;
  /** The Worked header reveals turn content; other rows reveal their own body. */
  revealScope?: 'local' | 'turn';
  ariaLabel?: string;
  dataTestId?: string;
  /** Extra classes for the row (host padding, alignment). */
  extent?: 'content' | 'fill' | 'remaining';
  /** Content after the words, such as change counts. */
  trailing?: ReactNode;
  /** Keep the chevron visible at rest instead of only on hover. */
  chevronAtRest?: boolean;
  /**
   * Stretch the toggle's hit area, hover and focus ring over the nearest
   * positioned ancestor, for a row that has other controls beside the toggle.
   * Those controls stay clickable by being positioned too.
   */
  stretched?: boolean;
  /**
   * The row of one step (a tool call, a helper agent, a thought), not a turn
   * header or a run's line. At every chat detail level it takes the tool call
   * row: message-sized text, a 16px icon at the default stroke, and its words
   * on one line.
   */
  step?: boolean;
  /**
   * A transcript event row (Woke up, Loaded tools): the chat meta text style
   * of `meta`, with tighter padding so a run of events sits close together.
   */
  quiet?: boolean;
  /**
   * A minor informational row such as "Reverted turn": the chat meta text style
   * (the "Message from" line's small tertiary ink) with normal row padding.
   */
  meta?: boolean;
}

/** The lighter ink of a row's detail, for words that sit beside the row. */
export const STEP_ROW_DETAIL_INK_CLASS = 'fg-tertiary';

/** One shimmer sweep, matching `canopy-text-shimmer-strong` in the tokens CSS. */
const SHIMMER_CYCLE_MS = 2400;

export type ShimmerStyle = CSSProperties & {
  '--canopy-shimmer-delay'?: string;
};

/**
 * Starts a row's shimmer at the point the document clock has reached in the
 * cycle, so every live row sweeps in step and a row that remounts or starts
 * running mid-turn joins the sweep instead of restarting it.
 */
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

/**
 * A badge row's words: each run of plain text in its own span that keeps its
 * width while a badge or snippet beside it shrinks, so the tool name stays
 * whole and the target ends in "…" first. Only when the words alone outgrow
 * the line do they end in an ellipsis too. A label wrapped in one span
 * becomes a line of its own that keeps the same order.
 */
function truncatingWords(label: ReactNode): ReactNode {
  // The live group carries its label through this transparent tense wrapper.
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
    // A lone space stays plain text: a flex line draws no box for it (the
    // gap spaces the parts), but copied and spoken text keeps the space.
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
    // The row of a tool call card, its words and
    // code badges on one line where only a badge's text shrinks.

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
          // A 16px glyph on the 12 line puts the words on the 36 line, the
          // same as every other block's text after a glyph.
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
          // 4px from the words, half the icon gap: the chevron belongs to
          // them.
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
    // A row with a glyph is 32px tall: the steps' rhythm, with no gap
    // between rows. A header without one keeps its own height.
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

/**
 * Opened step content: starts on the row's words (the 16px icon plus the
 * row's 8px gap), no box around prose.
 */
export const STEP_ROW_BODY_CLASS = 'pb-1 pl-6 text-s';

/**
 * A run of steps: rows with no gap between them (the 32px row is the
 * rhythm), including across provider message boundaries.
 */
export const STEP_GROUP_BODY_CLASS = 'flex flex-col';

/** An opened group's steps, each glyph on the group row's words. */
export const STEP_GROUP_NESTED_BODY_CLASS = `${STEP_GROUP_BODY_CLASS} pl-6`;
/**
 * The same under a row with its own 12px text inset (the live line): its
 * words start 12px further in, so its opened content does too.
 */
export const STEP_GROUP_INSET_NESTED_BODY_CLASS = `${STEP_GROUP_BODY_CLASS} pl-9 pr-3`;
