import { type JSX, useId } from 'react';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  SettingsMultiSelect,
  SettingsSelect,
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
  | 'pipelineAdvisorEnabled'
  | 'pipelineAdvisorAutomaticRuns'
>;

type WorkflowMonitorMode = 'all' | 'failed' | 'off';

const WORKFLOW_MONITOR_OPTIONS = [
  {
    value: 'all',
    label: 'All runs',
    description: 'As each run starts, while it runs, and when it ends',
  },
  {
    value: 'failed',
    label: 'Failed runs only',
    description: 'Once, after a run fails',
  },
  { value: 'off', label: 'Off', description: 'Only when you start it' },
] as const satisfies readonly {
  value: WorkflowMonitorMode;
  label: string;
  description: string;
}[];

function workflowMonitorMode(
  preferences: AgentDefaultsPreferences,
): WorkflowMonitorMode {
  if (!preferences.pipelineAdvisorEnabled) return 'off';
  return preferences.pipelineAdvisorAutomaticRuns;
}

function workflowMonitorPatch(
  mode: WorkflowMonitorMode,
): Partial<PreferencesData> {
  return mode === 'off'
    ? { pipelineAdvisorEnabled: false }
    : { pipelineAdvisorEnabled: true, pipelineAdvisorAutomaticRuns: mode };
}

interface AgentDefaultsRowsProps {
  readonly preferences: AgentDefaultsPreferences;
  readonly onChange: (patch: Partial<PreferencesData>) => void;
}

const DEFERRED_TOOLS_OPTIONS = DEFERRED_TOOLS_ROW_DESCRIPTORS.map((row) => ({
  value: row.field,
  label: row.title,
  testId: row.testId,
}));

/**
 * Settings › Advanced › Agents: agent settings whose planned homes do not
 * exist yet, so they wait here. Deferred plugin loading belongs in Customize,
 * the worktree summary and its plugins in the Activity panel, and workflow
 * monitoring in workflow settings.
 */
export function AgentDefaultsRows({
  preferences,
  onChange,
}: AgentDefaultsRowsProps): JSX.Element {
  const summaryId = useId();
  const monitorId = useId();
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
            options={DEFERRED_TOOLS_OPTIONS}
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
      <SettingsRow
        label="Monitor workflow runs"
        htmlFor={monitorId}
        description="Workflow Advisor reviews runs with your workflow monitor model, which counts toward that model's usage. You can still monitor any run from its details."
        control={
          <SettingsSelect
            id={monitorId}
            options={WORKFLOW_MONITOR_OPTIONS}
            value={workflowMonitorMode(preferences)}
            onValueChange={(next): void => onChange(workflowMonitorPatch(next))}
            data-testid="pipeline-advisor-automatic-runs-select"
          />
        }
      />
    </>
  );
}
