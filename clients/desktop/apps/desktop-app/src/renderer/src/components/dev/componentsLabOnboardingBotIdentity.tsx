import { useMemo, useState, type JSX } from 'react';
import type { BotAvatarGenerateResponse } from '@canopy/protocol/bot-avatar-generation';
import {
  OnboardingBotIdentity,
  type OnboardingBotIdentityProps,
} from '@canopy/ui-shared/components';
import { useBotColorTheme } from '@canopy/ui-shared/components/bots';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

const SUGGESTIONS = ['Juno', 'Otto', 'Pixel', 'Sage'] as const;
const SEEDS = ['Orchestrator', 'lab-1', 'lab-2', 'lab-3', 'lab-4'] as const;

function noop(): void {}

/** The lab has no model: Describe one opens, and Generate says it failed. */
async function failingGenerator(): Promise<BotAvatarGenerateResponse> {
  return await Promise.resolve({ ok: false, reason: 'failed' });
}

type FixedProps = Omit<OnboardingBotIdentityProps, 'rootRef' | 'theme'>;

const WITHOUT_GENERATOR: FixedProps = {
  name: '',
  onNameChange: noop,
  nameMaxLength: 40,
  error: null,
  suggestions: SUGGESTIONS,
  tileSeeds: SEEDS,
  selectedTile: null,
  onSelectTile: noop,
  onShuffle: noop,
  onUseGenerated: noop,
};

const BASE: FixedProps = {
  ...WITHOUT_GENERATOR,
  generateAvatar: failingGenerator,
};

/** One state of the fields, in the dialog's section width (316px). */
function Fixed(props: FixedProps): JSX.Element {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const ref = useMemo(() => ({ current: root }), [root]);
  const theme = useBotColorTheme(ref);
  return (
    <div className="w-79">
      <OnboardingBotIdentity {...props} rootRef={setRoot} theme={theme} />
    </div>
  );
}

function NoGenerator(): JSX.Element {
  return <Fixed {...WITHOUT_GENERATOR} />;
}

/** Live: type, pick a suggestion or a tile, Shuffle. */
function Live(): JSX.Element {
  const [name, setName] = useState<string>(SUGGESTIONS[0]);
  // The step opens with the first tile picked (CAN-10520).
  const [selected, setSelected] = useState<number | null>(0);
  const [round, setRound] = useState(0);
  const first = name.trim() === '' ? 'Orchestrator' : name.trim();
  const seeds = [
    round === 0 ? first : `${first}#${String(round)}`,
    ...SEEDS.slice(1).map((seed) => `${seed}-${String(round)}`),
  ];
  return (
    <Fixed
      {...BASE}
      name={name}
      onNameChange={setName}
      tileSeeds={seeds}
      selectedTile={selected}
      onSelectTile={setSelected}
      onShuffle={(): void => {
        setRound(round + 1);
        setSelected(null);
      }}
    />
  );
}

/**
 * The first-run "Make it yours" fields (CAN-10443): the Orchestrator's name
 * with suggestions (the first fills the field), then tile avatars with Shuffle and
 * Describe one.
 */
export function OnboardingBotIdentitySpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel
        title="Live"
        hint="The first suggestion fills the field, and the first tile is picked and follows the name as you type. A suggestion fills the field; clearing it keeps Orchestrator. Shuffle draws new tiles. The step draws its suggestions at random; the lab's are fixed."
      >
        <Live />
      </SpecimenPanel>
      <SpecimenPanel title="States">
        <SpecimenGrid min={340}>
          <SpecimenCell label="As it opens: the first suggestion fills the field">
            <Fixed {...BASE} name={SUGGESTIONS[0]} />
          </SpecimenCell>
          <SpecimenCell label="Cleared: Orchestrator is the placeholder">
            <Fixed {...BASE} />
          </SpecimenCell>
          <SpecimenCell label="A suggestion and a tile picked">
            <Fixed
              {...BASE}
              name="Pixel"
              tileSeeds={['Pixel', ...SEEDS.slice(1)]}
              selectedTile={0}
            />
          </SpecimenCell>
          <SpecimenCell label="The name is taken">
            <Fixed
              {...BASE}
              name="Atlas"
              tileSeeds={['Atlas', ...SEEDS.slice(1)]}
              error="Another Bot already uses this name."
            />
          </SpecimenCell>
          <SpecimenCell label="The save failed">
            <Fixed
              {...BASE}
              name="Juno"
              tileSeeds={['Juno', ...SEEDS.slice(1)]}
              selectedTile={2}
              error="Couldn’t save the name and avatar. Try again."
            />
          </SpecimenCell>
          <SpecimenCell label="Saving: nothing can change">
            <Fixed {...BASE} name="Juno" selectedTile={1} disabled />
          </SpecimenCell>
          <SpecimenCell label="A long name, at the 40-character limit">
            <Fixed {...BASE} name="The very patient assistant of the studio" />
          </SpecimenCell>
          <SpecimenCell label="No generator: no Describe one">
            <NoGenerator />
          </SpecimenCell>
        </SpecimenGrid>
      </SpecimenPanel>
    </div>
  );
}
