import { type JSX, useState } from 'react';
import { CustomizeSidebarModal } from '@canopy/ui-app';
import {
  DEFAULT_SIDEBAR_NAV_LAYOUT,
  DEFAULT_SIDEBAR_SECTION_LAYOUT,
  type SidebarSectionId,
  type SidebarSectionLayout,
} from '@canopy/protocol/sidebar';
import { Button } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

interface CustomizeState {
  readonly label: string;
  readonly sectionLayout: SidebarSectionLayout;
  readonly botsAvailable: boolean;
}

const states: readonly CustomizeState[] = [
  {
    label: 'Default',
    sectionLayout: DEFAULT_SIDEBAR_SECTION_LAYOUT,
    botsAvailable: true,
  },
  {
    label: 'Reordered, Chats hidden',
    sectionLayout: {
      order: ['projects', 'chats', 'bots', 'shared'],
      hidden: ['chats'],
    },
    botsAvailable: true,
  },
  {
    label: 'Bots unavailable',
    sectionLayout: DEFAULT_SIDEBAR_SECTION_LAYOUT,
    botsAvailable: false,
  },
];

function CustomizeOpener({
  state,
}: {
  readonly state: CustomizeState;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" size="compact" onClick={() => setOpen(true)}>
        Open
      </Button>
      {open && (
        <CustomizeSidebarModal
          navLayout={DEFAULT_SIDEBAR_NAV_LAYOUT}
          sectionLayout={state.sectionLayout}
          isNavKeyShown={(key) => key !== 'remote-control'}
          isSectionAvailable={(section: SidebarSectionId) =>
            section !== 'bots' || state.botsAvailable
          }
          onSave={noop}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function CustomizeSidebarSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Customize sidebar"
      hint="Open a state; drag the nav rows across More menu, drag the sections, and switch sections off. Projects can move but not hide. Save does nothing here."
    >
      {states.map((state) => (
        <SpecimenCell key={state.label} label={state.label}>
          <CustomizeOpener state={state} />
        </SpecimenCell>
      ))}
    </SpecimenPanel>
  );
}
