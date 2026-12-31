import { useState, type JSX } from 'react';
import {
  BotHeldTaskNotice,
  BotHeldTaskQueuedMessage,
  BotWorkAtOnceSetting,
  type BotWorkAtOnceValue,
} from '@canopy/ui-app/bots';
import { AgentStateGlyph, WorkEntryRow } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

/**
 * CAN-10290: a held Bot task's Waiting line and row status, and the Work at
 * once control its Change opens. CAN-10389: the row's hourglass in the
 * spinner's place, and the held first message greyed as queued.
 */
export function BotHeldTaskSpecimen(): JSX.Element {
  const [changes, setChanges] = useState(0);
  const [value, setValue] = useState<BotWorkAtOnceValue>(1);
  return (
    <SpecimenPanel
      title="Held Bot task"
      hint="Change opens the Bot's settings scrolled to Work at once, with that control focused."
    >
      {([1, 2, 3] as const).map((workAtOnce) => (
        <SpecimenCell
          key={workAtOnce}
          label={`Waiting, Work at once ${workAtOnce}`}
        >
          <BotHeldTaskNotice
            workAtOnce={workAtOnce}
            onChange={(): void => setChanges((count) => count + 1)}
            testId={`lab-bot-held-task-notice-${workAtOnce}`}
          />
        </SpecimenCell>
      ))}
      <SpecimenCell label="Row status: Working, then Waiting (same box)">
        <div className="flex items-center gap-2">
          <AgentStateGlyph
            state="working"
            slot="row"
            testId="lab-bot-held-task-working-glyph"
          />
          <AgentStateGlyph
            state="held"
            slot="row"
            testId="lab-bot-held-task-held-glyph"
          />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Chat row, waiting (hover hides the hourglass)" wide>
        <div className="w-64">
          <WorkEntryRow
            title="Research the hourglass"
            testId="lab-bot-held-task-row"
            entryId="lab-bot-held-task-row"
            held
            onOpen={noop}
            onDelete={noop}
          />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Waiting chat: queued first message" wide>
        <BotHeldTaskQueuedMessage
          text="Write a short essay about hourglasses."
          testId="lab-bot-held-task-queued-message"
        />
      </SpecimenCell>
      <SpecimenCell label="Change target">
        {changes > 0 ? (
          <div data-testid="lab-bot-held-task-change-target">
            <BotWorkAtOnceSetting
              value={value}
              saving={false}
              failure={null}
              loadFailed={false}
              onRetry={(): void => undefined}
              onChange={setValue}
              focusRequest={changes}
            />
          </div>
        ) : (
          <span className="text-s fg-tertiary">Press Change above.</span>
        )}
      </SpecimenCell>
    </SpecimenPanel>
  );
}
