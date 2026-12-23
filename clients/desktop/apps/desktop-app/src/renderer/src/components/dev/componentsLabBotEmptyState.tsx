import type { JSX } from 'react';
import { EMPTY_BOT_TRIGGER_SETTINGS } from '@canopy/protocol/bots/bot-triggers';
import {
  BOT_EMPTY_STATE_COPY,
  BotEmptyState,
  NOTHING_STARTS_BOT,
  botStartsWhen,
  type BotEmptyStateProps,
} from '@canopy/ui-app/bots';
import { BotGlyph } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

/** The Web Portal's: nothing can be changed there. */
const READ_ONLY: BotEmptyStateProps = {
  avatar: <BotGlyph value={{ kind: 'default' }} size="md" />,
  name: 'CI fixer',
  isDefault: false,
  description:
    'Looks into failed CI runs, finds the cause and fixes real failures.',
  pinCount: 2,
  pinNames: ['canopy', 'web'],
  startsWhen: NOTHING_STARTS_BOT,
  triggersTab: true,
  hint: BOT_EMPTY_STATE_COPY.hint,
};

const CUSTOM: BotEmptyStateProps = { ...READ_ONLY, onEdit: noop };

const STARTED = botStartsWhen({
  triggers: {
    ...EMPTY_BOT_TRIGGER_SETTINGS,
    github: {
      events: { ci_failed: true, pr_merged: false, review_requested: true },
    },
  },
  answersTelegram: true,
  schedules: [
    {
      id: 'routine-1',
      name: 'Standup summary',
      kind: 'chat',
      schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
      status: { kind: 'on' },
      local: true,
      switchable: true,
    },
  ],
});

const states: readonly {
  readonly label: string;
  readonly props: BotEmptyStateProps;
}[] = [
  {
    label: 'Orchestrator: its default job, with a pencil',
    props: {
      ...CUSTOM,
      name: 'Orchestrator',
      isDefault: true,
      description: null,
      pinCount: 0,
      pinNames: [],
    },
  },
  {
    label: 'Custom Bot, only messages start it; two tiles split the row',
    props: CUSTOM,
  },
  {
    label: 'Triggers, Telegram and a schedule; Mode (Bot modes on)',
    props: {
      ...CUSTOM,
      startsWhen: STARTED,
      mode: { label: 'Asks first', onEdit: noop },
    },
  },
  {
    label: 'No job: Not described yet, with a pencil; no project',
    props: { ...CUSTOM, description: null, pinCount: 0, pinNames: [] },
  },
  {
    label: 'Long text; pins whose names are unknown',
    props: {
      ...CUSTOM,
      name: 'A Bot with a very long name that keeps going past the header',
      description:
        'Reads every deploy notice across all of the projects it is pinned to, checks each rollout went out cleanly, compares error rates before and after, and flags anything that looks off.',
      pinCount: 3,
      pinNames: null,
      startsWhen: STARTED,
    },
  },
  {
    label: 'Web Portal: read only, no pencils or Mode',
    props: {
      ...READ_ONLY,
      startsWhen: STARTED,
      hint: BOT_EMPTY_STATE_COPY.hintPlain,
    },
  },
  {
    label: 'Web Portal, no job: no job line',
    props: { ...READ_ONLY, description: null },
  },
];

export function BotEmptyStateSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Bot empty state"
      hint="An empty Bot chat. The pencil after the job opens General, where a Bot's description is edited (Instructions for the Orchestrator). Hover or focus a pencil to read Edit in settings; the grid takes 1, 2 or 3 columns with its width, never more than its tiles."
    >
      {states.map((state) => (
        <SpecimenCell key={state.label} label={state.label}>
          <BotEmptyState {...state.props} />
        </SpecimenCell>
      ))}
    </SpecimenPanel>
  );
}
