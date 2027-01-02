import { useState, type JSX } from 'react';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type { DefaultBotIdentityControls } from '@canopy/app-state/bots';
import { OrchestratorIdentityField } from '@canopy/ui-app/bots';
import { SettingsRowsGroup } from '@canopy/ui-shared/components';
import { SpecimenPanel } from './componentsLabParts';

const DEFAULT_NAME = 'Orchestrator';

function Identity({
  initialName,
  savedName = DEFAULT_NAME,
  nameError = null,
  saving = false,
  prefix,
}: {
  readonly initialName: string;
  readonly savedName?: string;
  readonly nameError?: DefaultBotIdentityControls['nameError'];
  readonly saving?: boolean;
  readonly prefix: string;
}): JSX.Element {
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState('');
  const [glyph, setGlyph] = useState<BotGlyph>({ kind: 'default' });
  return (
    <div className="max-w-120">
      <SettingsRowsGroup surface="compact">
        <OrchestratorIdentityField
          testIdPrefix={prefix}
          identity={{
            editable: true,
            glyph,
            name,
            nameError,
            canResetName: savedName !== DEFAULT_NAME,
            description,
            descriptionTooLong: false,
            setDescription,
            discardChanges: (): void => {
              setName(savedName);
              setDescription('');
              setGlyph({ kind: 'default' });
            },
            pins: [],
            dirty:
              name !== savedName ||
              description !== '' ||
              glyph.kind !== 'default',
            saving,
            failure: null,
            setGlyph,
            setName,
            resetName: (): void => setName(DEFAULT_NAME),
            setPins: (): void => undefined,
            save: (): Promise<boolean> => Promise.resolve(true),
          }}
        />
      </SettingsRowsGroup>
    </div>
  );
}

export function OrchestratorIdentitySpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel title="Default name">
        <Identity initialName={DEFAULT_NAME} prefix="lab-identity-default" />
      </SpecimenPanel>
      <SpecimenPanel title="Renamed" hint="Reset puts the default name back">
        <Identity
          initialName="Juno"
          savedName="Juno"
          prefix="lab-identity-renamed"
        />
      </SpecimenPanel>
      <SpecimenPanel title="Name already used">
        <Identity
          initialName="Design Review"
          nameError="taken"
          prefix="lab-identity-taken"
        />
      </SpecimenPanel>
      <SpecimenPanel title="Saving">
        <Identity initialName="Juno" saving prefix="lab-identity-saving" />
      </SpecimenPanel>
    </div>
  );
}
