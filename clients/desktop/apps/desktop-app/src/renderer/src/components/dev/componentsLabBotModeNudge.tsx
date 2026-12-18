import { useState, type JSX } from 'react';
import type { BotModeNudgeClass } from '@canopy/protocol/bots/bot-mode-nudge';
import { BotModeNudgeCard, BotModeChangedLine } from '@canopy/ui-app/bots';
import { Button } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

/** How long a sample save takes, so the saving state can be seen. */
const SAVE_MS = 1500;

type Phase =
  | 'offer'
  | 'confirming'
  | 'saving'
  | 'failed'
  | 'switched'
  | 'hidden';

/**
 * One card with the host's states, its saves faked: `fails` makes the save
 * fail once, then succeed.
 */
function NudgeSample({
  action,
  count,
  fails = false,
}: {
  readonly action: BotModeNudgeClass;
  readonly count: number;
  readonly fails?: boolean;
}): JSX.Element {
  const [phase, setPhase] = useState<Phase>('offer');
  const [failedOnce, setFailedOnce] = useState(false);
  if (phase === 'switched')
    return <BotModeChangedLine mode="autopilot" announce />;
  if (phase === 'hidden')
    return (
      <span className="text-s fg-tertiary">
        Hidden for this streak.{' '}
        <Button variant="link" onClick={(): void => setPhase('offer')}>
          Reset
        </Button>
      </span>
    );
  return (
    <BotModeNudgeCard
      botName="Release Bot"
      action={action}
      count={count}
      confirming={phase !== 'offer'}
      saving={phase === 'saving'}
      saveFailed={phase === 'failed'}
      onSwitch={(): void => setPhase('confirming')}
      onConfirm={(): void => {
        setPhase('saving');
        setTimeout(() => {
          const fail = fails && !failedOnce;
          setFailedOnce(true);
          setPhase(fail ? 'failed' : 'switched');
        }, SAVE_MS);
      }}
      onNotNow={(): void => setPhase('hidden')}
      onSettings={(): void => undefined}
    />
  );
}

export function BotModeNudgeSpecimen(): JSX.Element {
  return (
    <SpecimenPanel>
      <SpecimenCell label="Merges">
        <NudgeSample action="merge" count={5} />
      </SpecimenCell>
      <SpecimenCell label="Messages, save fails once">
        <NudgeSample action="send-message" count={7} fails />
      </SpecimenCell>
      <SpecimenCell label="Sharing, settings and deletes">
        <NudgeSample action="share-settings-delete" count={5} />
      </SpecimenCell>
      {/* CAN-10204: the rows main records in a Bot's Primary chat. */}
      <SpecimenCell label="Recorded in the chat: a mode, and the default">
        <BotModeChangedLine mode="read-only" />
        <BotModeChangedLine mode={null} />
      </SpecimenCell>
    </SpecimenPanel>
  );
}
