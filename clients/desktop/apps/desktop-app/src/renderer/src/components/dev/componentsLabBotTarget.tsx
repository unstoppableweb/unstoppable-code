import type { JSX } from 'react';
import {
  BotTargetLabel,
  BotTargetOption,
  PickerList,
  ProjectlessChatOption,
  type BotTarget,
} from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

/** A 2x2 mosaic, the shape a saved tile avatar has, as an image glyph. */
const TILE_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAf0lEQVR4nO3VwQ2AIBBEUZqxMsu2A+3BcDcyzMCs7oGEmz88Ehct235J6zhvaZUFfAOAp7NAt9EAcPYQgCkFgDx+VqA1hZ53AMbcADC3CcQdQL23AjC/dRNwbS2P6RjvBx69E3jtzZ/rEAD3If8DG8D04wDZZwX4PiUg9Qv4H6hiFmNKn1JVWgAAAABJRU5ErkJggg==';

const targets: readonly {
  readonly label: string;
  readonly target: BotTarget;
}[] = [
  {
    label: 'Default name and mark',
    target: { name: 'Orchestrator', glyph: { kind: 'default' } },
  },
  {
    label: 'Renamed, icon avatar',
    target: {
      name: 'Juno',
      glyph: {
        kind: 'icon',
        name: 'rocket',
        color: { kind: 'theme', key: 'categorical-3' },
      },
    },
  },
  {
    label: 'Renamed, long name',
    target: {
      name: 'The research assistant who reads everything first',
      glyph: {
        kind: 'emoji',
        emoji: '🦉',
        color: { kind: 'theme', key: 'categorical-5' },
      },
    },
  },
  {
    label: 'Tile avatar (image)',
    target: {
      name: 'Juno',
      glyph: { kind: 'image', mediaType: 'image/png', data: TILE_PNG },
    },
  },
];

/**
 * The Orchestrator as a Home target (CAN-10441): its row ahead of Chats in
 * the target control, in every state, and the trigger label while chosen.
 */
export function BotTargetSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Bot target"
      hint="The row leads the target control's list, above Chat without a project. With Bots off it is not listed and the trigger names the project as before."
    >
      {targets.map(({ label, target }) => (
        <SpecimenCell key={label} label={label}>
          <PickerList aria-label={label} className="w-72">
            <BotTargetOption target={target} onClick={noop} />
            <BotTargetOption target={target} onClick={noop} active />
            <BotTargetOption target={target} onClick={noop} selected />
            <ProjectlessChatOption onClick={noop} />
          </PickerList>
        </SpecimenCell>
      ))}
      {targets.map(({ label, target }) => (
        <SpecimenCell key={`${label}-trigger`} label={`${label}: trigger`}>
          <div className="max-w-52">
            <BotTargetLabel target={target} />
          </div>
        </SpecimenCell>
      ))}
    </SpecimenPanel>
  );
}
