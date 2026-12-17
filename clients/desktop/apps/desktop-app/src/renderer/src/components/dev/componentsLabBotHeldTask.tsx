import { useState, type JSX } from 'react';
import {
  BotHeldTaskNotice,
  BotHeldTaskStatus,
  BotWorkAtOnceSetting,
  type BotWorkAtOnceValue,
} from '@canopy/ui-app/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

/**
 * CAN-10290: a held Bot task's Waiting line and row status, and the Work at
 * once control its Change opens.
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
      <SpecimenCell label="Row status">
        <div className="flex items-center gap-1">
          <span className="text-s fg-primary">Bot-created task</span>
          <BotHeldTaskStatus testId="lab-bot-held-task-status" />
        </div>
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
