import { ControlButton } from '../../primitives/Button';
import type { JSX } from 'react';
import type {
  TurnOutcomeCounts,
  TurnOutcomeStepDetail,
} from '@canopy/protocol/remote-control/shell';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { StepTenseProvider, useChatAppName } from '../chat-look';
import { getToolDisplayInfo } from './tool-display';
import { summarizeToolOutcome } from './tool-outcome-summary';
import { TURN_OUTCOME_ORDER } from './turn-outcome-label';

/** How many steps the tooltip lists before "+N more". */
export const TURN_OUTCOME_TOOLTIP_LIMIT = 5;

/**
 * Blocked steps first, then errored ones, then interrupted ones, each in the
 * given (transcript) order: the order a click on the outcome lands in.
 */
export function orderTurnOutcomeSteps(
  steps: readonly TurnOutcomeStepDetail[],
): TurnOutcomeStepDetail[] {
  return TURN_OUTCOME_ORDER.flatMap((outcome) =>
    steps.filter((step) => step.outcome === outcome),
  );
}

/**
 * Marks an errored step a later call of the same kind succeeded after, the
 * per-step form of the header's "2 failed, 1 recovered" (CAN-8937). An
 * unmarked error says nothing more: whether it mattered is not known.
 */
export const TURN_OUTCOME_RECOVERED_LABEL = 'Recovered';

/**
 * The count-only sentences for a turn whose rows are not loaded: "1 step was
 * blocked", "2 steps failed, 1 recovered", "1 step was interrupted".
 */
export function formatTurnOutcomeSentences(
  outcomes: TurnOutcomeCounts | undefined,
  recoveredFailed = 0,
): string[] {
  const sentences: string[] = [];
  if (outcomes && outcomes.blocked > 0) {
    sentences.push(
      outcomes.blocked === 1
        ? '1 step was blocked'
        : `${outcomes.blocked} steps were blocked`,
    );
  }
  if (outcomes && outcomes.failed > 0) {
    const failed =
      outcomes.failed === 1
        ? '1 step failed'
        : `${outcomes.failed} steps failed`;
    const recovered = Math.min(recoveredFailed, outcomes.failed);
    sentences.push(
      recovered <= 0
        ? failed
        : recovered === outcomes.failed
          ? `${failed}, ${outcomes.failed === 1 ? 'recovered' : 'all recovered'}`
          : `${failed}, ${recovered} recovered`,
    );
  }
  if (outcomes && outcomes.interrupted > 0) {
    sentences.push(
      outcomes.interrupted === 1
        ? '1 step was interrupted'
        : `${outcomes.interrupted} steps were interrupted`,
    );
  }
  return sentences;
}

export interface TurnOutcomeTooltipProps {
  outcomes?: TurnOutcomeCounts;
  /** How many of the errors a later call recovered, for the count sentences. */
  recoveredFailed?: number;
  /** The outcome steps from loaded rows; empty or omitted shows counts only. */
  steps?: readonly TurnOutcomeStepDetail[];
  /** Jump to one step. Without it, entries are plain rows. */
  onSelectStep?: (toolUseId: string) => void;
}

function TurnOutcomeTooltipEntry({
  step,
  onSelectStep,
}: {
  step: TurnOutcomeStepDetail;
  onSelectStep?: (toolUseId: string) => void;
}): JSX.Element {
  const { label } = getToolDisplayInfo(step.toolName, step.input);
  const brandAppName = useChatAppName();
  // The shared Tooltip's title and description pair, left-aligned for a
  // list: what the step did, then why it stopped. No glyph or color; the
  // reason names the outcome, and "Recovered" marks an error a later call
  // of the same kind got past.
  const body = (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="flex min-w-0 items-baseline gap-2">
        <span
          className={`min-w-0 flex-1 truncate text-2xs font-medium leading-tight ${REPLAY_BLOCK_CLASS}`}
          data-turn-outcome-step-label=""
        >
          {/* Keep the step label stable; the reason below names its outcome. */}
          <StepTenseProvider value={step.outcome}>{label}</StepTenseProvider>
        </span>
        {step.recovered === true && (
          <span
            className="flex-shrink-0 text-3xs leading-tight fg-tertiary"
            data-turn-outcome-step-recovered=""
          >
            {TURN_OUTCOME_RECOVERED_LABEL}
          </span>
        )}
      </span>
      <span
        className={`mt-0.5 line-clamp-2 break-words text-3xs leading-snug fg-secondary ${REPLAY_BLOCK_CLASS}`}
        data-turn-outcome-step-reason=""
      >
        {summarizeToolOutcome(step, brandAppName)}
      </span>
    </span>
  );
  const rowClass = 'flex w-full items-start rounded-sm px-1.5 py-1';
  if (!onSelectStep) {
    return (
      <div className={rowClass} data-turn-outcome-step={step.toolUseId}>
        {body}
      </div>
    );
  }
  return (
    <ControlButton
      type="button"
      presentation="turn-outcome-step"
      data-turn-outcome-step={step.toolUseId}
      onClick={(): void => onSelectStep(step.toolUseId)}
    >
      {body}
    </ControlButton>
  );
}

/**
 * The outcome control's tooltip: each blocked, errored or interrupted step's
 * label and a one-line reason (a recovered error says so), in that order, up
 * to {@link TURN_OUTCOME_TOOLTIP_LIMIT}
 * then "+N more". A turn whose rows aren't loaded (a paged desktop turn)
 * has counts but no steps, so it says the counts in a sentence instead.
 *
 * Labels and reasons quote tool input and output, and this content portals
 * out of the transcript's replay-blocked wrapper, so they carry
 * `REPLAY_BLOCK_CLASS` themselves. Reasons are derived here, so nothing is
 * summarized until the tooltip is shown.
 */
export function TurnOutcomeTooltip({
  outcomes,
  recoveredFailed,
  steps,
  onSelectStep,
}: TurnOutcomeTooltipProps): JSX.Element {
  if (!steps || steps.length === 0) {
    return (
      <div
        className="flex flex-col gap-0.5 px-1.5 py-1 text-2xs leading-tight"
        data-testid="turn-outcome-tooltip"
      >
        {formatTurnOutcomeSentences(outcomes, recoveredFailed).map(
          (sentence) => (
            <p key={sentence}>{sentence}</p>
          ),
        )}
      </div>
    );
  }
  const ordered = orderTurnOutcomeSteps(steps);
  const shown = ordered.slice(0, TURN_OUTCOME_TOOLTIP_LIMIT);
  // Counts can cover steps the rows can't name (a Portal call without an
  // id, or a desktop count projected past the loaded rows).
  const counted =
    (outcomes?.blocked ?? 0) +
    (outcomes?.failed ?? 0) +
    (outcomes?.interrupted ?? 0);
  const more = Math.max(counted, ordered.length) - shown.length;
  return (
    <div className="flex flex-col" data-testid="turn-outcome-tooltip">
      <ul className="flex flex-col">
        {shown.map((step) => (
          <li key={step.toolUseId}>
            <TurnOutcomeTooltipEntry step={step} onSelectStep={onSelectStep} />
          </li>
        ))}
      </ul>
      {more > 0 && (
        <p
          className="px-1.5 py-1 text-3xs leading-tight fg-tertiary"
          data-turn-outcome-more={more}
        >
          +{more} more
        </p>
      )}
    </div>
  );
}
