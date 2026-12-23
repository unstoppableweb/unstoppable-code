import { ControlButton } from '../../primitives/Button';
import {
  forwardRef,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEventHandler,
  type ReactNode,
} from 'react';
import { ChevronRightIcon } from '../../icons';
import { useIsPhone } from '../../primitives/useMediaQuery';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';
import type {
  TurnOutcomeCounts,
  TurnOutcomeStepDetail,
} from '@canopy/protocol/remote-control/shell';
import { HoverCard } from '../../primitives/HoverCard';
import { describeStepCounts, type StepKind } from './step-words';
import { TurnOutcomeTooltip } from './TurnOutcomeTooltip';
import { TurnOutcomeWords } from './TurnOutcomeWords';
import {
  formatTurnOutcomeLabel,
  turnOutcomeEntries,
} from './turn-outcome-label';
import type { TurnCompletionStatus } from './turn-completion-status';
import { STEP_ROW_DETAIL_INK_CLASS } from './StepRow';
import { TurnWorkHeader } from './TurnWorkHeader';

/**
 * Tool-counts summary surfaced on collapsed turn groups. Mirrors the
 * `RemoteControlChatTurnGroupEntity.summary` shape from `@canopy/protocol` so the
 * desktop and the web portal can pass the wire counts straight through.
 */
export interface TurnSummary {
  thinking?: number;
  messages?: number;
  bash?: number;
  read?: number;
  edit?: number;
  write?: number;
  plan?: number;
  grep?: number;
  glob?: number;
  todo?: number;
  web?: number;
  agent?: number;
  askUser?: number;
  scriptOutput?: number;
  claude?: number;
  watcher?: number;
  canopy?: number;
  graph?: number;
  appAdvisor?: number;
  pipelineEditor?: number;
  computerUse?: number;
  other?: number;
}

export interface CollapsedTurnSummaryProps {
  /** Aggregate tool counts produced by the host. */
  summary: TurnSummary;
  /** Whether the parent currently shows the expanded intermediate region. */
  isExpanded: boolean;
  /** Click handler. Hosts can leave this unset for read-only summaries. */
  onToggle?: () => void;
  /**
   * Optional wall-clock duration of the collapsed turn, in milliseconds.
   *
   * Deliberately a value, not a timer. Every host that could supply this
   * already owns the turn's start and end — the desktop transcript from its
   * turn records, the portal from the wire entity — and a clock started here
   * would be a second, disagreeing source of truth that also kept a collapsed
   * row re-rendering forever. Omit it and the header reads "Worked" with no
   * time.
   *
   * Non-finite or non-positive values render nothing rather than "0s" or
   * "NaNs", so a host can pass a computed difference through without guarding
   * it first.
   */
  elapsedMs?: number;
  /**
   * How the turn ended. The clean chat look's header says "Failed after …",
   * "Stopped after …" or "Interrupted after …" instead of "Worked for …".
   * Defaults to complete.
   */
  completionStatus?: TurnCompletionStatus;
  /**
   * How many counted steps a safety check blocked, ran into an error, or
   * were interrupted. Omit when the host has no outcome metadata; that is unknown, not
   * zero.
   */
  outcomes?: TurnOutcomeCounts;
  /**
   * How many of the errors a later call of the same kind recovered. Omit
   * when unknown; the header then says the plain error count.
   */
  recoveredFailed?: number;
  /**
   * The blocked, errored and interrupted steps behind `outcomes`, from loaded rows, for
   * the outcome tooltip. Omit when the rows aren't loaded; the tooltip then
   * says the counts only.
   */
  outcomeSteps?: readonly TurnOutcomeStepDetail[];
  /**
   * Bring an outcome step into view: the given one, or the first
   * affected step when `undefined`. Omit when the host can't reveal rows; the
   * outcome then only describes them.
   */
  onJumpToOutcome?: (toolUseId?: string) => void;
}

const SUMMARY_STEP_KINDS: Partial<Record<keyof TurnSummary, StepKind>> = {
  thinking: 'thinking',
  bash: 'command',
  scriptOutput: 'command',
  read: 'read',
  edit: 'edit',
  write: 'edit',
  grep: 'search',
  glob: 'search',
  todo: 'tasks',
  web: 'web',
  agent: 'agent',
  askUser: 'question',
  graph: 'graph',
  // `plan` counts the plan comment tools (RespondToComment and friends), not
  // a written plan: the run line counts them as tools too.
};

/** Every counted summary key, in reading order. Messages are not steps. */
const SUMMARY_STEP_ORDER: readonly (keyof TurnSummary)[] = [
  'thinking',
  'bash',
  'read',
  'edit',
  'write',
  'plan',
  'grep',
  'glob',
  'todo',
  'web',
  'agent',
  'askUser',
  'scriptOutput',
  'claude',
  'watcher',
  'canopy',
  'graph',
  'appAdvisor',
  'pipelineEditor',
  'computerUse',
  'other',
];

/**
 * A turn summary's steps by kind, in reading order, for the clean chat look's
 * plain-words row. Tools without a kind of their own count as "used N
 * tools".
 */
export function turnSummaryStepCounts(
  summary: TurnSummary,
): [StepKind, number][] {
  const counts: [StepKind, number][] = [];
  for (const key of SUMMARY_STEP_ORDER) {
    const count = summary[key] ?? 0;
    if (count > 0) counts.push([SUMMARY_STEP_KINDS[key] ?? 'other', count]);
  }
  return counts;
}

/** Whether a turn has any blocked, errored or interrupted step to report. */
export function hasTurnOutcomes(
  outcomes: TurnOutcomeCounts | undefined,
): boolean {
  return turnOutcomeEntries(outcomes).length > 0;
}

/** How many steps a turn took: every counted step, never a message. */
export function countTurnSteps(
  counts: Iterable<readonly [StepKind, number]>,
): number {
  let total = 0;
  for (const [, count] of counts) total += count;
  return total;
}

/** The nonzero outcomes in words, blocked first: `1 blocked, 2 failed, 1 interrupted`. */
function formatTurnOutcomeWords(
  outcomes: TurnOutcomeCounts | undefined,
  recoveredFailed?: number,
): string {
  return turnOutcomeEntries(outcomes)
    .map((entry) =>
      formatTurnOutcomeLabel(entry.key, entry.count, recoveredFailed),
    )
    .join(', ');
}

/**
 * The summary control's accessible name: the header's visible words, then
 * what the steps did and how they went, in the same words as the hover and
 * the run lines: `Agent steps: Worked for 3m, ran 4 commands, used 2 tools,
 * 1 blocked, 2 failed`. It leads with "Agent steps" so the control keeps the
 * name automation finds it by. Messages are not steps.
 */
export function formatTurnSummaryAriaLabel(
  stepCounts: Iterable<readonly [StepKind, number]>,
  outcomes?: TurnOutcomeCounts,
  recoveredFailed?: number,
  visibleLabel?: string,
): string {
  const words = describeStepCounts(stepCounts);
  const detail = [
    visibleLabel ?? '',
    words.charAt(0).toLowerCase() + words.slice(1),
    formatTurnOutcomeWords(outcomes, recoveredFailed),
  ]
    .filter((part) => part !== '')
    .join(', ');
  return detail === '' ? 'Agent steps' : `Agent steps: ${detail}`;
}

export interface TurnOutcomeControlProps {
  outcomes?: TurnOutcomeCounts;
  /** How many of the errors a later call of the same kind recovered. */
  recoveredFailed?: number;
  /** Start with a `·` separator, for words that follow other words. */
  leadingSeparator?: boolean;
  /** The steps behind the counts, for the tooltip; omit when not loaded. */
  outcomeSteps?: readonly TurnOutcomeStepDetail[];
  /**
   * Bring a step into view: the given one, or the first affected step. When
   * omitted the control only describes the steps.
   */
  onJumpToOutcome?: (toolUseId?: string) => void;
}

/** Keys that move focus from the outcome button into its tooltip's entries. */
const OUTCOME_TOOLTIP_OPEN_KEYS: readonly string[] = ['ArrowDown'];

/**
 * "· 1 blocked · 2 failed · 1 interrupted": what went wrong in a finished
 * turn, said quietly in {@link TurnOutcomeWords}, the same words a run of
 * steps ends with. No glyph and no color: the words carry the meaning.
 *
 * The words are a control of their own beside the turn's
 * toggle, never inside it. Hover or keyboard focus shows
 * {@link TurnOutcomeTooltip}: which steps were blocked or ran into an error
 * and why. With `onJumpToOutcome` the words are a button that brings the
 * first affected step into view, and each tooltip entry brings its own;
 * ArrowDown moves into the entries. Without it the words are a focusable
 * span, so the tooltip stays reachable and nothing promises a jump.
 *
 * Jumping (or Escape) closes the tooltip until the pointer, focus or ArrowDown
 * brings it back, so focus is on the document before the host lands on the
 * row. Renders
 * nothing when the turn has no outcome to report.
 */
export function TurnOutcomeControl({
  outcomes,
  recoveredFailed,
  outcomeSteps,
  onJumpToOutcome,
  leadingSeparator = true,
}: TurnOutcomeControlProps): JSX.Element | null {
  const [dismissed, setDismissed] = useState(false);
  const shownRef = useRef(false);
  if (!outcomes || !hasTurnOutcomes(outcomes)) return null;

  const words = formatTurnOutcomeWords(outcomes, recoveredFailed);
  const hasSteps = (outcomeSteps?.length ?? 0) > 0;
  const jump = (toolUseId?: string): void => {
    setDismissed(true);
    onJumpToOutcome?.(toolUseId);
  };
  const reopen = (): void => setDismissed(false);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    // The open keys reopen a surface Escape closed; the tooltip then opens
    // it and moves focus in.
    if (OUTCOME_TOOLTIP_OPEN_KEYS.includes(event.key)) {
      reopen();
      return;
    }
    // An interactive surface only handles Escape while focus is inside it;
    // from the trigger, close it here and keep focus where it is. Once
    // closed, Escape belongs to whoever handles it next.
    if (event.key !== 'Escape' || dismissed || !shownRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    setDismissed(true);
  };
  const triggerProps = {
    'data-turn-outcomes': '',
    'data-turn-blocked': outcomes.blocked || undefined,
    'data-turn-failed': outcomes.failed || undefined,
    'data-turn-interrupted': outcomes.interrupted || undefined,
    'data-testid': 'turn-outcome-control',
    // The pointer coming back or focus arriving again reopens it; leaving
    // doesn't, or the surface would flash during its close grace period.
    onMouseEnter: reopen,
    onFocus: reopen,
    onKeyDown,
  };
  const content = (
    <TurnOutcomeWords
      outcomes={outcomes}
      recoveredFailed={recoveredFailed}
      leadingSeparator={leadingSeparator}
    />
  );
  const trigger = onJumpToOutcome ? (
    <ControlButton
      type="button"
      {...triggerProps}
      presentation="agent-block-output"
      appearance={{ layout: 'wrapped', touch: 'contained' }}
      aria-label={`${words}, show steps`}
      onClick={(event): void => {
        event.stopPropagation();
        jump(undefined);
      }}
    >
      {content}
    </ControlButton>
  ) : (
    <span
      tabIndex={hasSteps ? 0 : undefined}
      className="focus-ring rounded-sm whitespace-normal text-pretty"
      {...triggerProps}
    >
      {content}
    </span>
  );

  return (
    <span className={`inline-flex min-w-0 ${STEP_ROW_DETAIL_INK_CLASS}`}>
      <HoverCard
        // Without loaded steps the card could only say the counts again, so
        // the words stand alone: a tooltip never repeats a visible label.
        // Suppressing instead of unwrapping keeps the trigger mounted, so
        // focus stays on it when paged steps arrive.
        suppressed={!hasSteps}
        content={
          <TurnOutcomeTooltip
            outcomes={outcomes}
            recoveredFailed={recoveredFailed}
            steps={outcomeSteps}
            onSelectStep={onJumpToOutcome ? jump : undefined}
          />
        }
        deferUntilInteraction
        // Without a jump the entries are plain rows: a description to read,
        // not a surface to move into. A suppressed card can't open, so the
        // trigger mustn't announce a collapsed disclosure either.
        interactive={hasSteps && onJumpToOutcome !== undefined}
        containEvents
        open={dismissed ? false : undefined}
        onOpenChange={(open): void => {
          shownRef.current = open;
        }}
        triggerOpenKeys={OUTCOME_TOOLTIP_OPEN_KEYS}
        // The Tooltip's fill and corners; the rows carry the 10px by 6px
        // inset of its title and description pair, so a hovered row's fill
        // sits 4px inside the edge.
        surfacePadding="frame"
        surfaceClassName="w-max min-w-45 max-w-80"
        triggerWrapperClassName="z-10 min-w-0"
        dataTestId="turn-outcome-tooltip-surface"
      >
        {trigger}
      </HoverCard>
    </span>
  );
}

export interface CollapsedTurnSummaryRowProps {
  /** Whether the parent currently shows the expanded intermediate region. */
  isExpanded: boolean;
  /** Click handler. Hosts can leave this unset for read-only summaries. */
  onClick?: MouseEventHandler<HTMLButtonElement>;
  /** Accessible name, conventionally `Agent steps: …`. */
  ariaLabel: string;
  /** Test ID hook for automation, on the toggle button. */
  dataTestId?: string;
  /**
   * Positioning classes only, such as `ml-auto`. The row has no surface of
   * its own, so hosts must not add a background, border, radius, or shadow.
   */
  className?: string;
  /**
   * Whether the row takes the 44px phone-tier touch target. Defaults to
   * `true`; the desktop transcript opts out to keep its existing geometry.
   */
  phoneTouchTarget?: boolean;
  /** The toggle's content after the chevron: the step-count words. */
  children: ReactNode;
  /**
   * A control of its own after the toggle, such as
   * {@link TurnOutcomeControl}. It sits above the toggle's stretched hit
   * area, so its clicks never toggle the turn.
   */
  outcome?: ReactNode;
  /** Content at the row's end, such as the count chips; clicks toggle. */
  trailing?: ReactNode;
}

/**
 * The clickable shell of a collapsed turn summary: the toggle button, its
 * chevron, and the common row layout, with an optional outcome control and
 * trailing chips beside the toggle. Hosts supply the accessible name and the
 * content, so desktop and shared chip vocabularies can differ while the
 * control itself is defined once.
 *
 * WHY THE TOGGLE IS NOT THE ROW. The outcome is a control of its own (a
 * click jumps to the errored step), and interactive content can't nest in a
 * button. So the row is a wrapper: the toggle's `::before` stretches its hit
 * area and focus ring over the whole row, the outcome sits above it, and the
 * chips (which keep their `title`s) pass their clicks to the toggle. The
 * forwarded ref is the wrapper, the element whose width the row takes.
 *
 * The row sits directly on the chat background: no fill, border, radius, or
 * shadow, at rest, hovered, or expanded. Hover lifts the foreground instead,
 * and keyboard focus draws the shared `focus-ring` outline.
 */
export const CollapsedTurnSummaryRow = forwardRef<
  HTMLDivElement,
  CollapsedTurnSummaryRowProps
>(function CollapsedTurnSummaryRow(
  {
    isExpanded,
    onClick,
    ariaLabel,
    dataTestId,
    className = '',
    phoneTouchTarget = true,
    children,
    outcome,
    trailing,
  },
  ref,
): JSX.Element {
  // PHONE-TIER TOUCH TARGET. The compact `py-2` row is a ~30px tap target,
  // below the 44px floor the rest of the phone surface holds itself to, and it
  // is one of the few controls in a transcript a thumb actually has to hit.
  // Gated on the phone tier rather than on `pointer-coarse` so a touchscreen
  // laptop keeps the dense transcript it has room for.
  //
  // The gate is viewport-based, not host-based. The desktop main window sets
  // `minWidth: 800` (`apps/desktop-app/src/main/index.ts`), so the Code tab —
  // which reaches this component through `packages/ui-app`'s `TurnGroupView` —
  // never matches and keeps its dense row. The App Advisor popout can go down
  // to `APP_ADVISOR_MIN_WIDTH = 360`, where the larger target is wanted for the
  // same thumb-reach reason. See the matching note in `UserBubble`.
  const isPhone = useIsPhone();
  const toggleRef = useRef<HTMLButtonElement>(null);

  return (
    <div
      ref={ref}
      data-turn-summary-row=""
      className={`relative flex w-full items-center gap-3 px-3 py-2 pointer-coarse:py-0 ${CHAT_META_TEXT_CLASS} transition-colors hover:fg-primary${
        className === '' ? '' : ` ${className}`
      }${phoneTouchTarget && isPhone ? ' min-h-11' : ''}`}
    >
      <ControlButton
        ref={toggleRef}
        type="button"
        onClick={onClick}
        aria-expanded={isExpanded}
        aria-label={ariaLabel}
        data-testid={dataTestId}
        presentation="step-row-toggle"
        appearance={{
          hasIcon: false,
          stretched: true,
          extent: 'content',
          quiet: true,
        }}
      >
        {/* The step rows' one chevron: right when closed, turned down open. */}
        <span
          className={`flex-shrink-0 fg-tertiary transition-transform [&_svg]:size-3.5${isExpanded ? ' rotate-90' : ''}`}
          aria-hidden="true"
        >
          <ChevronRightIcon />
        </span>
        {children}
      </ControlButton>
      {outcome}
      {trailing != null && (
        // Pointer clicks on the chips toggle the turn; keyboard and screen
        // readers use the toggle itself, so this span needs no role or keys.
        <span
          className="relative flex items-center gap-3"
          data-turn-summary-trailing=""
          onClick={(): void => toggleRef.current?.click()}
        >
          {trailing}
        </span>
      )}
    </div>
  );
});

/**
 * A finished turn's header, "Worked for 3m 24s", that folds its steps away.
 * What the steps did reads as words on hover and in the accessible name.
 * State is owned by the caller so this stays a leaf component.
 */
export function CollapsedTurnSummary({
  summary,
  isExpanded,
  onToggle,
  elapsedMs,
  completionStatus = 'complete',
  outcomes,
  recoveredFailed,
  outcomeSteps,
  onJumpToOutcome,
}: CollapsedTurnSummaryProps): JSX.Element {
  const stepCounts = turnSummaryStepCounts(summary);

  // Clean chat look: the finished turn's header, "Worked for 3m 24s", opens
  // the steps; what they did reads as words on hover.
  return (
    <TurnWorkHeader
      elapsedMs={elapsedMs}
      live={false}
      completionStatus={completionStatus}
      expandable
      isOpen={isExpanded}
      onToggle={onToggle}
      ariaLabel={(label) =>
        formatTurnSummaryAriaLabel(stepCounts, outcomes, recoveredFailed, label)
      }
      title={describeStepCounts(stepCounts) || undefined}
      stepCount={countTurnSteps(stepCounts)}
      outcome={
        hasTurnOutcomes(outcomes) ? (
          <TurnOutcomeControl
            outcomes={outcomes}
            recoveredFailed={recoveredFailed}
            outcomeSteps={outcomeSteps}
            onJumpToOutcome={onJumpToOutcome}
            // Right after the header's chevron: no "·" before the words.
            leadingSeparator={false}
          />
        ) : undefined
      }
      dataTestId="turn-work-header"
    />
  );
}
