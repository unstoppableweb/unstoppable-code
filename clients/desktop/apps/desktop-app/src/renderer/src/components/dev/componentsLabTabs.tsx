import { useState, type JSX } from 'react';
import {
  SegmentedControl,
  Surface,
  TabBar,
  type TabBarItem,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  FolderIcon,
  SettingsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

type PageTab = 'overview' | 'runs' | 'settings' | 'danger';

const PAGE_TABS: readonly TabBarItem<PageTab>[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'runs', label: 'Runs', count: 12 },
  { id: 'settings', label: 'Settings' },
  { id: 'danger', label: 'Delete', tone: 'destructive' },
];

const ICON_TABS: readonly TabBarItem<PageTab>[] = [
  { id: 'overview', label: 'Chats', icon: <ChatIcon /> },
  { id: 'runs', label: 'Files', icon: <FolderIcon />, count: 3 },
  { id: 'settings', label: 'Settings', icon: <SettingsIcon /> },
];

function LiveTabBar({
  items,
  density,
  orientation,
  inset,
  scrollable,
}: {
  readonly items: readonly TabBarItem<PageTab>[];
  readonly density?: 'default' | 'compact';
  readonly orientation?: 'horizontal' | 'vertical';
  readonly inset?: 'none' | 'dialog';
  readonly scrollable?: boolean;
}): JSX.Element {
  const [value, setValue] = useState<PageTab>('overview');
  return (
    <TabBar
      label="Specimen tabs"
      items={items}
      value={value}
      onChange={setValue}
      density={density}
      orientation={orientation}
      inset={inset}
      scrollable={scrollable}
    />
  );
}

export function TabBarSpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel title="Page header" hint="Default density">
        <LiveTabBar items={PAGE_TABS} />
      </SpecimenPanel>
      <SpecimenPanel title="Dialog header" hint="Compact, 24px dialog inset">
        <Surface variant="subtle">
          <LiveTabBar items={PAGE_TABS} density="compact" inset="dialog" />
        </Surface>
      </SpecimenPanel>
      <SpecimenPanel
        title="Scrollable"
        hint="Narrower than its tabs: scroll sideways, the hiding end fades"
      >
        <div className="max-w-56">
          <LiveTabBar items={PAGE_TABS} density="compact" scrollable />
        </div>
      </SpecimenPanel>
      <SpecimenPanel title="With icons and a count">
        <SpecimenCell label="Horizontal" wide>
          <LiveTabBar items={ICON_TABS} />
        </SpecimenCell>
        <SpecimenCell label="Vertical, for a panel rail" wide>
          <LiveTabBar items={ICON_TABS} orientation="vertical" />
        </SpecimenCell>
      </SpecimenPanel>
    </div>
  );
}

type Mode = 'light' | 'dark' | 'system';

const MODE_OPTIONS = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
] as const;

function LiveSegmented({
  width,
  disabled,
  unavailable,
  optionDisabled,
  loading,
  semantics,
}: {
  readonly width?: 'control' | 'fill' | 'content';
  readonly disabled?: boolean;
  readonly unavailable?: boolean;
  readonly optionDisabled?: boolean;
  readonly loading?: boolean;
  readonly semantics?: 'toggle' | 'radio';
}): JSX.Element {
  const [value, setValue] = useState<Mode>('dark');
  return (
    <SegmentedControl
      label="Appearance"
      value={loading ? null : value}
      onChange={setValue}
      semantics={semantics}
      width={width}
      disabled={disabled}
      options={MODE_OPTIONS.map((option) => {
        if (option.value !== 'system') return option;
        if (unavailable) {
          return {
            ...option,
            unavailable: true,
            tooltip: 'Your organization sets this',
            tooltipLink: { text: 'See the policy', onClick: () => undefined },
          };
        }
        return optionDisabled ? { ...option, disabled: true } : option;
      })}
    />
  );
}

export function SegmentedControlSpecimen(): JSX.Element {
  return (
    <SpecimenPanel>
      <SpecimenGrid min={240}>
        <SpecimenCell label="control width (default)">
          <LiveSegmented />
        </SpecimenCell>
        <SpecimenCell label="content width">
          <LiveSegmented width="content" />
        </SpecimenCell>
        <SpecimenCell label="fill width" wide>
          <LiveSegmented width="fill" />
        </SpecimenCell>
        <SpecimenCell label="One option unavailable">
          <LiveSegmented unavailable />
        </SpecimenCell>
        <SpecimenCell label="One option disabled">
          <LiveSegmented optionDisabled />
        </SpecimenCell>
        <SpecimenCell label="Disabled">
          <LiveSegmented disabled />
        </SpecimenCell>
        <SpecimenCell label="Radio semantics, arrow keys">
          <LiveSegmented semantics="radio" width="content" />
        </SpecimenCell>
        <SpecimenCell label="Radio, one option unavailable">
          <LiveSegmented semantics="radio" width="content" unavailable />
        </SpecimenCell>
        <SpecimenCell label="Loading (value null)">
          <LiveSegmented loading />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}
