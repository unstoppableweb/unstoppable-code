import type { JSX } from 'react';
import { BotDecisionLine } from '@canopy/ui-shared/components/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

interface DecisionState {
  readonly label: string;
  readonly what: string;
  readonly reason: string;
  readonly overriddenLabel: string | null;
  readonly pending: boolean;
  readonly problem: string | null;
  /** False when the host cannot answer, so the row offers no Override. */
  readonly canOverride: boolean;
}

const WHAT = 'Merged the docs fix';
const REASON = 'Checks were green';

// Copy mirrors botDecisionOverrideLabel in @canopy/desktop-shared and the
// problem lines in the desktop BotDecisionToolLine.
const states: readonly DecisionState[] = [
  {
    label: 'Override offered',
    what: WHAT,
    reason: REASON,
    overriddenLabel: null,
    pending: false,
    problem: null,
    canOverride: true,
  },
  {
    label: 'Overriding',
    what: WHAT,
    reason: REASON,
    overriddenLabel: null,
    pending: true,
    problem: null,
    canOverride: true,
  },
  {
    label: 'Overridden: undo',
    what: WHAT,
    reason: REASON,
    overriddenLabel: 'Undo requested',
    pending: false,
    problem: null,
    canOverride: true,
  },
  {
    label: "Overridden: don't repeat",
    what: WHAT,
    reason: REASON,
    overriddenLabel: "Won't do this again in this chat",
    pending: false,
    problem: null,
    canOverride: true,
  },
  {
    label: 'Override failed',
    what: WHAT,
    reason: REASON,
    overriddenLabel: null,
    pending: false,
    problem: "Couldn't override. Try again.",
    canOverride: true,
  },
  {
    label: 'Saved, message not sent',
    what: WHAT,
    reason: REASON,
    overriddenLabel: 'Undo requested',
    pending: false,
    problem:
      'Override saved, but the message to the Bot was not sent. Tell the Bot in the chat.',
    canOverride: true,
  },
  {
    label: 'Not overridable here',
    what: WHAT,
    reason: REASON,
    overriddenLabel: null,
    pending: false,
    problem: "This decision can't be overridden here.",
    canOverride: true,
  },
  {
    label: 'No Override (host cannot answer)',
    what: WHAT,
    reason: REASON,
    overriddenLabel: null,
    pending: false,
    problem: null,
    canOverride: false,
  },
  {
    label: 'Long text',
    what: 'Renamed the release branch, rebased the three open fixes onto it and retargeted their pull requests',
    reason:
      'The old branch name clashed with the release checklist and every fix was already approved',
    overriddenLabel: null,
    pending: false,
    problem: null,
    canOverride: true,
  },
];

export function BotDecisionLineSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Bot Decided row"
      hint="A decision a Bot made on its own. Override opens the person's answer; the row then shows what it asked for. Long text truncates; hover for the full line."
    >
      {states.map((state) => (
        <SpecimenCell key={state.label} label={state.label}>
          <div className="max-w-130">
            <BotDecisionLine
              what={state.what}
              reason={state.reason}
              overriddenLabel={state.overriddenLabel}
              pending={state.pending}
              problem={state.problem}
              {...(state.canOverride ? { onOverride: noop } : {})}
            />
          </div>
        </SpecimenCell>
      ))}
    </SpecimenPanel>
  );
}
