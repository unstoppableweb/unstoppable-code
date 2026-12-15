import type { JSX } from 'react';
import {
  isSharedWorkflowRoutine,
  type SharedBotRoutine,
} from '@canopy/protocol/bots';
import { ChoiceField } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { SHARED_BOT_PREVIEW_COPY } from '../bots-copy';
import { SharedBotWorkflowRoutineList } from './SharedBotWorkflowRoutineList';

export interface SharedBotTurnOnRoutinesProps {
  /** The shared Bot's routines, as the dialog shows them. */
  readonly routines: readonly SharedBotRoutine[];
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly disabled?: boolean;
}

/**
 * CAN-9819: the Add dialog's "Turn on routines" consent, ticked by default:
 * the shared Bot's routines by name and the checkbox. Nothing when the Bot
 * has no routines. CAN-9550: a workflow routine is listed apart, with what it
 * runs and when; the checkbox doesn't cover it. Presentational: the host sends the ids listed here, with
 * the share's hash, as the consent, and main checks both at the write.
 */
export function SharedBotTurnOnRoutines({
  routines,
  checked,
  onCheckedChange,
  disabled = false,
}: SharedBotTurnOnRoutinesProps): JSX.Element | null {
  const chats = routines.filter((routine) => !isSharedWorkflowRoutine(routine));
  const workflows = routines.filter(isSharedWorkflowRoutine);
  return (
    <>
      {chats.length > 0 && (
        <div
          className="flex min-w-0 flex-col gap-2"
          data-testid="shared-bot-turn-on-routines"
        >
          <span className="text-s fg-secondary">
            {SHARED_BOT_PREVIEW_COPY.routines}
          </span>
          <ul className="flex flex-col gap-1 text-s">
            {chats.map((routine) => (
              <li
                key={routine.id}
                className={`${REPLAY_BLOCK_CLASS} truncate fg-primary`}
                data-testid="shared-bot-turn-on-routine"
              >
                {routine.name}
              </li>
            ))}
          </ul>
          <ChoiceField
            checked={checked}
            disabled={disabled}
            onChange={(event): void =>
              onCheckedChange(event.currentTarget.checked)
            }
            data-testid="shared-bot-turn-on-routines-checkbox"
            label={SHARED_BOT_PREVIEW_COPY.turnOnRoutines}
            description={
              checked
                ? SHARED_BOT_PREVIEW_COPY.turnOnRoutinesOn
                : SHARED_BOT_PREVIEW_COPY.turnOnRoutinesOff
            }
          />
          {workflows.length > 0 && (
            <span
              className="text-xs fg-secondary"
              data-testid="shared-bot-turn-on-routines-not-workflows"
            >
              {SHARED_BOT_PREVIEW_COPY.turnOnRoutinesNotWorkflows}
            </span>
          )}
        </div>
      )}
      {workflows.length > 0 && (
        <div
          className="flex min-w-0 flex-col gap-1"
          data-testid="shared-bot-workflow-routines"
        >
          <span className="text-s fg-secondary">
            {SHARED_BOT_PREVIEW_COPY.workflowRoutines}
          </span>
          <SharedBotWorkflowRoutineList
            routines={workflows}
            dataTestId="shared-bot-workflows"
            rowTestId="shared-bot-workflow"
          />
          <span
            className="text-xs fg-secondary"
            data-testid="shared-bot-workflow-routines-off"
          >
            {SHARED_BOT_PREVIEW_COPY.workflowRoutinesArriveOff}
          </span>
        </div>
      )}
    </>
  );
}
