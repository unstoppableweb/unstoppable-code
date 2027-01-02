import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { type JSX, useId } from 'react';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  SettingsMultiSelect,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { brandText } from '@/lib/brand';
import {
  DEFERRED_TOOLS_ROW_DESCRIPTORS,
  type DeferredToolsPreferenceField,
} from '../pluginsTabHelpers';
import { SettingsPluginPicker } from '../SettingsPluginPicker';
import { SettingsRow } from '../SettingsLayout';

type AgentDefaultsPreferences = Pick<
  PreferencesData,
  | DeferredToolsPreferenceField
  | 'worktreeSummaryEnabled'
  | 'worktreeSummaryPluginSelections'
>;

interface AgentDefaultsRowsProps {
  readonly preferences: AgentDefaultsPreferences;
  readonly onChange: (patch: Partial<PreferencesData>) => void;
}

export function AgentDefaultsRows({
  preferences,
  onChange,
}: AgentDefaultsRowsProps): JSX.Element {
  const botsOn = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const summaryId = useId();
  const deferredOn = DEFERRED_TOOLS_ROW_DESCRIPTORS.filter(
    (row) => preferences[row.field] ?? true,
  ).map((row) => row.field);

  return (
    <>
      <SettingsRow
        label="Deferred plugin loading"
        description="Lets agents find and turn on missing skills, plugins and MCP servers. Each chat can change this in its plugin picker."
        dataTestId="settings-deferred-plugin-loading"
        control={
          <SettingsMultiSelect
            aria-label="Deferred plugin loading"
            options={DEFERRED_TOOLS_ROW_DESCRIPTORS.map((row) => ({
              value: row.field,
              label:
                row.field === 'deferredToolsAppAdvisorEnabled' && botsOn
                  ? 'Bots'
                  : row.title,
              testId: row.testId,
            }))}
            values={deferredOn}
            onValuesChange={(values): void => {
              const patch: Partial<PreferencesData> = {};
              for (const row of DEFERRED_TOOLS_ROW_DESCRIPTORS) {
                const on = values.includes(row.field);
                if (on !== deferredOn.includes(row.field))
                  patch[row.field] = on;
              }
              onChange(patch);
            }}
            data-testid="settings-deferred-plugin-loading-select"
          />
        }
      />
      <SettingsRow
        label="Worktree summary"
        htmlFor={summaryId}
        description="An Activity panel summary for the whole worktree."
        control={
          <ToggleSwitch
            id={summaryId}
            checked={preferences.worktreeSummaryEnabled}
            label="Worktree summary"
            onChange={(next): void =>
              onChange({ worktreeSummaryEnabled: next })
            }
            dataTestId="settings-worktree-summary-enabled"
          />
        }
      />
      {preferences.worktreeSummaryEnabled && (
        <SettingsPluginPicker
          label="Summary generator plugins"
          description={`Loaded when ${brandText.appName} writes whole-worktree summaries.`}
          selections={preferences.worktreeSummaryPluginSelections}
          onChange={(selections): void =>
            onChange({ worktreeSummaryPluginSelections: selections })
          }
        />
      )}
    </>
  );
}
