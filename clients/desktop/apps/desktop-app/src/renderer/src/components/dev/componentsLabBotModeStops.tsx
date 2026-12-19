import type { JSX } from 'react';
import type { BotModeStepBlock } from '@canopy/protocol/bots/bot-mode-step-block';
import { BotModeBlockNotice, BotModeScheduleImpact } from '@canopy/ui-app/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const GATE_TEXT =
  "This work is limited to Decides small things, so this action needs the person's approval, and it can't be requested from here. The call didn't run; continue without it, or ask the person to do it or to change the Bot's mode.";

const BLOCKS: readonly {
  readonly label: string;
  readonly block: BotModeStepBlock;
}[] = [
  {
    label: 'Needs approval (a command)',
    block: {
      reason: 'needs_approval',
      mode: 'decides-small-things',
      botId: 'bot_01aaaaaaaaaaaaaaaaaaaaaaaa',
      actionClass: 'shell',
    },
  },
  {
    label: 'Not allowed at this mode',
    block: {
      reason: 'blocked',
      mode: 'read-only',
      botId: 'bot_01aaaaaaaaaaaaaaaaaaaaaaaa',
      actionClass: 'local-change',
    },
  },
  {
    label: 'Only on Autopilot',
    block: {
      reason: 'unclassified',
      mode: 'decides-small-things',
      botId: 'bot_01aaaaaaaaaaaaaaaaaaaaaaaa',
      actionClass: 'unclassified',
    },
  },
  {
    label: 'Mode unreadable: no Review',
    block: {
      reason: 'mode_unavailable',
      mode: null,
      botId: null,
      actionClass: 'shell',
    },
  },
];

const noop = (): void => undefined;

/**
 * CAN-10162 R5: a run's step a Bot's mode stopped, and the schedules a
 * Bot's mode keeps from running alone.
 */
export function BotModeStopsSpecimen(): JSX.Element {
  return (
    <SpecimenPanel>
      {BLOCKS.map(({ label, block }) => (
        <SpecimenCell key={label} label={label} wide>
          <BotModeBlockNotice
            block={block}
            botName={block.botId === null ? null : 'Release Bot'}
            details={GATE_TEXT}
            onReview={noop}
          />
        </SpecimenCell>
      ))}
      <SpecimenCell
        label="No Review action (another window can't open it)"
        wide
      >
        <BotModeBlockNotice
          block={
            BLOCKS[0]?.block ?? {
              reason: 'needs_approval',
              mode: 'decides-small-things',
              botId: null,
              actionClass: 'shell',
            }
          }
          botName="Release Bot"
        />
      </SpecimenCell>
      <SpecimenCell
        label="Schedules impact: one paused, one on, long name"
        wide
      >
        <BotModeScheduleImpact
          mode="decides-small-things"
          items={[
            {
              id: 'a',
              name: 'Build cost dashboard',
              requiredMode: 'autopilot',
              enabled: false,
            },
            {
              id: 'b',
              name: 'Weekly release notes for every repository in the organization, drafted and posted',
              requiredMode: 'autopilot',
              enabled: true,
            },
          ]}
          onReview={noop}
          onOpenSchedule={noop}
        />
      </SpecimenCell>
      <SpecimenCell
        label="Schedules impact inside the mode dialog (no Review)"
        wide
      >
        <BotModeScheduleImpact
          mode="asks-first"
          items={[
            {
              id: 'c',
              name: 'Nightly triage',
              requiredMode: 'decides-small-things',
              enabled: true,
            },
          ]}
        />
      </SpecimenCell>
    </SpecimenPanel>
  );
}
