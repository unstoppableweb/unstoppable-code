import type { JSX } from 'react';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BotEmptyState, type BotEmptyStateProps } from '@canopy/ui-app/bots';
import { BotGlyph } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

const READ_ONLY: BotEmptyStateProps = {
  avatar: <BotGlyph value={{ kind: 'default' }} botId="ci-fixer" size="xl" />,
  name: 'CI fixer',
  isDefault: false,
  description:
    'Looks into failed CI runs, finds the cause and fixes real failures.',
};

const CUSTOM: BotEmptyStateProps = { ...READ_ONLY, onEdit: noop };

const states: readonly {
  readonly label: string;
  readonly props: BotEmptyStateProps;
}[] = [
  {
    label: 'Orchestrator with its default job',
    props: {
      ...CUSTOM,
      avatar: (
        <BotGlyph
          value={{ kind: 'default' }}
          botId={APP_ADVISOR_BOT_ID}
          size="xl"
        />
      ),
      name: 'Orchestrator',
      isDefault: true,
      description: null,
    },
  },
  {
    label: 'Custom Bot with a description',
    props: CUSTOM,
  },
  {
    label: 'Bot mode',
    props: {
      ...CUSTOM,
      mode: { label: 'Asks first', onEdit: noop },
    },
  },
  {
    label: 'Bot mode still loading',
    props: { ...CUSTOM, mode: 'loading' },
  },
  {
    label: 'Bot mode without Customize',
    props: { ...READ_ONLY, mode: { label: 'Asks first', onEdit: noop } },
  },
  {
    label: 'Bot mode that is read only',
    props: { ...READ_ONLY, mode: { label: 'Asks first' } },
  },
  {
    label: 'First message prompt',
    props: { ...CUSTOM, description: null },
  },
  {
    label: 'Long name and description',
    props: {
      ...CUSTOM,
      name: 'A Bot with a very long name that keeps going past the header',
      mode: { label: 'Decides small things', onEdit: noop },
      description:
        'Reads every deploy notice across all of the projects it is pinned to, checks each rollout went out cleanly, compares error rates before and after, and flags anything that looks off.',
    },
  },
  {
    label: 'Web Portal with a description',
    props: READ_ONLY,
  },
  {
    label: 'Web Portal with a first message prompt',
    props: { ...READ_ONLY, description: null },
  },
];

export function BotEmptyStateSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Bot empty state"
      hint="Customize opens the Bot's settings. The Web Portal has no Customize button because Bot settings are read only there."
    >
      {states.map((state) => (
        <SpecimenCell key={state.label} label={state.label}>
          <BotEmptyState {...state.props} />
        </SpecimenCell>
      ))}
    </SpecimenPanel>
  );
}
