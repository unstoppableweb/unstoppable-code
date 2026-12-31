import type { JSX } from 'react';
import {
  BotGlyph,
  BotHoverCardBody,
  MenuSurface,
  type BotHoverCardFacts,
} from '@canopy/ui-shared/components';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

const MINUTE = 60_000;
// Ages are relative to when the lab loads.
const now = Date.now();

const IDLE: BotHoverCardFacts = {
  working: false,
  unreadCount: 0,
  needsYou: false,
  tasks: [],
  scheduleCount: 0,
  watcherCount: 0,
};

const STATES: readonly {
  readonly label: string;
  readonly name: string;
  readonly facts: BotHoverCardFacts;
}[] = [
  {
    label: 'Idle, nothing driven, no reply yet',
    name: 'Orchestrator',
    facts: IDLE,
  },
  {
    label: 'Idle after a reply, with a schedule',
    name: 'Morning digest',
    facts: {
      ...IDLE,
      lastReplyAt: now - 18 * 60 * MINUTE,
      nextRun: { name: 'Daily standup summary', when: 'Today, 6:00 PM' },
      scheduleCount: 1,
    },
  },
  {
    label: 'Working, needs you, unread, every activity line',
    name: 'Release captain',
    facts: {
      working: true,
      workingTitle: 'Ship the usage-limit hotfix',
      workingSince: now - 4 * MINUTE,
      unreadCount: 2,
      needsYou: true,
      tasks: [
        {
          id: 'p/1',
          title: 'Fix sidebar flicker on project switch',
          pr: { state: 'open', ciStatus: 'passing', label: '#1201' },
        },
        {
          id: 'p/2',
          title: 'Queue the usage-limit retry',
          pr: {
            state: 'open',
            inMergeQueue: true,
            mergeQueuePhase: 'awaiting_checks',
            label: '#1202',
          },
        },
        {
          id: 'p/3',
          title:
            'Daemon worker switchover follow-up with a title long enough to fade',
          pr: { state: 'open', ciStatus: 'failing', label: '#1203' },
        },
        { id: 'p/4', title: 'Draft release notes' },
        { id: 'p/5', title: 'Triage new crash reports' },
      ],
      nextRun: { name: 'Morning triage', when: 'Tomorrow, 9:00 AM' },
      scheduleCount: 3,
      watcherCount: 4,
    },
  },
  {
    label: "Working, chat not loaded here; tasks couldn't be read",
    name: 'PR shepherd',
    facts: { ...IDLE, working: true, unreadCount: 1, tasks: null },
  },
  {
    // CAN-10656: web Remote Control before its chat read answers, or after
    // it fails; the Status line is left out rather than guessed.
    label: 'Status not known (web read pending or failed), a schedule',
    name: 'Morning digest',
    facts: {
      ...IDLE,
      working: null,
      nextRun: { name: 'Daily standup summary', when: 'Today, 6:00 PM' },
      scheduleCount: 1,
    },
  },
  {
    label: 'Status not known, nothing else known',
    name: 'Scout',
    facts: { ...IDLE, working: null },
  },
];

/** BotHoverCardBody in each state a sidebar Bot row's card can show. */
export function BotHoverCardSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Bot hover card"
      hint="Shown beside a sidebar Bot row on hover, on the worktree card's surface"
    >
      <SpecimenGrid min={300}>
        {STATES.map(({ label, name, facts }) => (
          <SpecimenCell key={label} label={label}>
            <MenuSurface role="presentation" padding="readout" className="w-72">
              <BotHoverCardBody
                name={name}
                glyph={
                  <BotGlyph
                    value={{ kind: 'default' }}
                    size="xs"
                    emojiTile={false}
                  />
                }
                facts={facts}
              />
            </MenuSurface>
          </SpecimenCell>
        ))}
      </SpecimenGrid>
    </SpecimenPanel>
  );
}
