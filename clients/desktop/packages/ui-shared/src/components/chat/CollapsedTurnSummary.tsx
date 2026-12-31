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
  summary: TurnSummary;
  isExpanded: boolean;
  onToggle?: () => void;
  elapsedMs?: number;
  completionStatus?: TurnCompletionStatus;
  outcomes?: TurnOutcomeCounts;
  recoveredFailed?: number;
  outcomeSteps?: readonly TurnOutcomeStepDetail[];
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
};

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

export function hasTurnOutcomes(
  outcomes: TurnOutcomeCounts | undefined,
): boolean {
  return turnOutcomeEntries(outcomes).length > 0;
}

export function countTurnSteps(
  counts: Iterable<readonly [StepKind, number]>,
): number {
  let total = 0;
  for (const [, count] of counts) total += count;
  return total;
}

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
  recoveredFailed?: number;
  leadingSeparator?: boolean;
  outcomeSteps?: readonly TurnOutcomeStepDetail[];
  onJumpToOutcome?: (toolUseId?: string) => void;
}

const OUTCOME_TOOLTIP_OPEN_KEYS: readonly string[] = ['ArrowDown'];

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
    if (OUTCOME_TOOLTIP_OPEN_KEYS.includes(event.key)) {
      reopen();
      return;
    }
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
        interactive={hasSteps && onJumpToOutcome !== undefined}
        containEvents
        open={dismissed ? false : undefined}
        onOpenChange={(open): void => {
          shownRef.current = open;
        }}
        triggerOpenKeys={OUTCOME_TOOLTIP_OPEN_KEYS}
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
  isExpanded: boolean;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  ariaLabel: string;
  dataTestId?: string;
  className?: string;
  phoneTouchTarget?: boolean;
  children: ReactNode;
  outcome?: ReactNode;
  trailing?: ReactNode;
}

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
            leadingSeparator={false}
          />
        ) : undefined
      }
      dataTestId="turn-work-header"
    />
  );
}
