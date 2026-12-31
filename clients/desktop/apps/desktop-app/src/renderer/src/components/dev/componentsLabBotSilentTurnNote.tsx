import type { JSX } from 'react';
import { BotSilentTurnNote } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

/** The quiet line a silent Bot turn shows, for each thing that can start it. */
export function BotSilentTurnNoteSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Silent Bot turn note"
      hint="Shown in place of a Bot reply that was exactly the silence token."
    >
      <SpecimenCell label="Started by a person's message" wide>
        <BotSilentTurnNote input="person" />
      </SpecimenCell>
      <SpecimenCell label="Started by background input" wide>
        <BotSilentTurnNote input="background" />
      </SpecimenCell>
    </SpecimenPanel>
  );
}
