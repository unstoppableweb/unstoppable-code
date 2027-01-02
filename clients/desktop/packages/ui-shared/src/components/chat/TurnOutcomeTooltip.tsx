import { ListRow, ListRowStatic } from '../../primitives/ListRow';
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

export const TURN_OUTCOME_TOOLTIP_LIMIT = 5;

export function orderTurnOutcomeSteps(
  steps: readonly TurnOutcomeStepDetail[],
): TurnOutcomeStepDetail[] {
  return TURN_OUTCOME_ORDER.flatMap((outcome) =>
    steps.filter((step) => step.outcome === outcome),
  );
}

export const TURN_OUTCOME_RECOVERED_LABEL = 'Recovered';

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
  recoveredFailed?: number;
  steps?: readonly TurnOutcomeStepDetail[];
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
  const title = (
    <span
      className={`text-2xs font-medium ${REPLAY_BLOCK_CLASS}`}
      data-turn-outcome-step-label=""
    >
      <StepTenseProvider value={step.outcome}>{label}</StepTenseProvider>
    </span>
  );
  const slots = {
    size: 'sm',
    description: (
      <span
        className={`line-clamp-2 whitespace-normal break-words text-3xs leading-snug ${REPLAY_BLOCK_CLASS}`}
        data-turn-outcome-step-reason=""
      >
        {summarizeToolOutcome(step, brandAppName)}
      </span>
    ),
    trailing:
      step.recovered === true ? (
        <span
          className="text-3xs fg-tertiary"
          data-turn-outcome-step-recovered=""
        >
          {TURN_OUTCOME_RECOVERED_LABEL}
        </span>
      ) : undefined,
    'data-turn-outcome-step': step.toolUseId,
  } as const;
  if (!onSelectStep) return <ListRowStatic {...slots}>{title}</ListRowStatic>;
  return (
    <ListRow {...slots} onClick={(): void => onSelectStep(step.toolUseId)}>
      {title}
    </ListRow>
  );
}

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
          className="px-2 py-1 text-3xs leading-tight fg-tertiary"
          data-turn-outcome-more={more}
        >
          +{more} more
        </p>
      )}
    </div>
  );
}
