import { useState, type JSX } from 'react';
import {
  BotContextProjectChip,
  BotSilentRunFold,
} from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

/** The removable project chip a Bot's composer shows above the input. */
export function BotContextProjectChipSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Bot composer project chip"
      hint="The project that goes with the next message as hidden context."
    >
      <SpecimenCell label="Short project name" wide>
        <BotContextProjectChip name="canopy" onRemove={noop} />
      </SpecimenCell>
      <SpecimenCell label="Long project name truncates" wide>
        <div className="w-48">
          <BotContextProjectChip
            name="A very long project name that does not fit in the composer"
            onRemove={noop}
          />
        </div>
      </SpecimenCell>
    </SpecimenPanel>
  );
}

function SilentRunFoldCell({
  label,
  count,
  initiallyOpen,
}: {
  readonly label: string;
  readonly count: number;
  readonly initiallyOpen: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <SpecimenCell label={label} wide>
      <BotSilentRunFold
        count={count}
        open={open}
        onToggle={() => setOpen((value) => !value)}
      />
    </SpecimenCell>
  );
}

/** The quiet line a run of silent background Bot turns folds into. */
export function BotSilentRunFoldSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Silent Bot run fold"
      hint="Background turns the Bot handled without a reply, folded into one line."
    >
      <SilentRunFoldCell
        label="One turn, closed"
        count={1}
        initiallyOpen={false}
      />
      <SilentRunFoldCell
        label="Several turns, closed"
        count={3}
        initiallyOpen={false}
      />
      <SilentRunFoldCell label="Several turns, open" count={3} initiallyOpen />
    </SpecimenPanel>
  );
}
