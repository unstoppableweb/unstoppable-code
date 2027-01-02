import type { JSX, ReactNode } from 'react';
import {
  SettingsGroup,
  SettingsSegmentedControl,
} from '@/components/settings/SettingsLayout';
import type { SettingsScope } from '../WorktreeSettingsControls';

const SCOPE_OPTIONS = [
  {
    value: 'source',
    label: 'Source controlled',
    dataTestId: 'project-settings-scope-source',
  },
  {
    value: 'local',
    label: 'Local override',
    dataTestId: 'project-settings-scope-local',
  },
] as const;

interface ProjectSettingsScopeGroupProps {
  readonly scope: SettingsScope;
  readonly onScopeChange: (next: SettingsScope) => void;
  readonly children?: ReactNode;
}

export function ProjectSettingsScopeGroup({
  scope,
  onScopeChange,
  children,
}: ProjectSettingsScopeGroupProps): JSX.Element {
  return (
    <div className="flex flex-col gap-3" data-testid="project-settings-scope">
      <div>
        <SettingsSegmentedControl
          label="Settings scope"
          value={scope}
          options={SCOPE_OPTIONS}
          onChange={onScopeChange}
        />
      </div>
      <SettingsGroup>{children}</SettingsGroup>
    </div>
  );
}
