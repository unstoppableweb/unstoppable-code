import type { JSX } from 'react';
import { SettingsNextTurnNotice } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

/**
 * The notice above the composer while a reply runs after the chat's settings
 * changed (CAN-7356). It has one state; the cells show it at the composer's
 * width and at a narrow width, where the message wraps.
 */
export function SettingsNextTurnSpecimen(): JSX.Element {
  return (
    <SpecimenPanel title="SettingsNextTurnNotice: settings changed during a reply">
      <SpecimenCell label="Composer width" wide>
        <div className="w-full max-w-xl">
          <SettingsNextTurnNotice />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Narrow width: the message wraps" wide>
        <div className="w-full max-w-xs">
          <SettingsNextTurnNotice />
        </div>
      </SpecimenCell>
    </SpecimenPanel>
  );
}
