import type { JSX } from 'react';
import {
  BotCheckInCard,
  BotSuggestionLine,
  BotWorkLine,
} from '@canopy/ui-shared/components/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

const TITLE = 'Schedule the design review';
const LONG_TITLE =
  'Collect the feedback from the three design reviews, merge it into one list and send it to the team before Friday';
const HOURS = 'Weekdays, 9:00 AM to 6:00 PM.';

interface LineState {
  readonly label: string;
  readonly created: boolean;
  readonly title: string;
  readonly open: boolean;
}

const lines: readonly LineState[] = [
  { label: 'Tracking, with Open', created: true, title: TITLE, open: true },
  { label: 'Updated, with Open', created: false, title: TITLE, open: true },
  {
    label: 'No Open (no Work panel here)',
    created: true,
    title: TITLE,
    open: false,
  },
  { label: 'Long title', created: true, title: LONG_TITLE, open: true },
];

interface CardState {
  readonly label: string;
  readonly hoursLabel: string;
  readonly busy: boolean;
  readonly problem: string | null;
}

// Copy mirrors the desktop TrackingLineCheckInCard and formatBotActiveHours.
const cards: readonly CardState[] = [
  { label: 'Offered', hoursLabel: HOURS, busy: false, problem: null },
  { label: 'Any time', hoursLabel: 'Any time.', busy: false, problem: null },
  { label: 'Saving', hoursLabel: HOURS, busy: true, problem: null },
  {
    label: 'Save failed',
    hoursLabel: HOURS,
    busy: false,
    problem: "Couldn't save. Try again.",
  },
];

export function BotWorkLineSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Bot work rows"
      hint="A TrackWork call as one quiet line with Open, the one-time card that offers check-ins under the newest tracking line, and the label above a granted suggestion. Long titles truncate."
    >
      {lines.map((state) => (
        <SpecimenCell key={state.label} label={state.label}>
          <div className="max-w-130">
            <BotWorkLine
              created={state.created}
              title={state.title}
              {...(state.open ? { onOpen: noop } : {})}
            />
          </div>
        </SpecimenCell>
      ))}
      {cards.map((state) => (
        <SpecimenCell key={state.label} label={`Check-in card: ${state.label}`}>
          <div className="max-w-130">
            <BotCheckInCard
              hoursLabel={state.hoursLabel}
              busy={state.busy}
              problem={state.problem}
              onNotNow={noop}
              onTurnOn={noop}
            />
          </div>
        </SpecimenCell>
      ))}
      <SpecimenCell label="Suggestion label">
        <BotSuggestionLine />
      </SpecimenCell>
    </SpecimenPanel>
  );
}
