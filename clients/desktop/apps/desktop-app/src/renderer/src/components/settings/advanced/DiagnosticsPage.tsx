import { type JSX, type ReactNode, useId } from 'react';
import { ToggleSwitch } from '@canopy/ui-shared/components';
import { brandText } from '@/lib/brand';
import { CodeGraphGenerationQueue } from '../CodeGraphGenerationQueue';
import { MemoryReportRow } from '../MemoryDiagnosticsRows';
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsSection,
} from '../SettingsLayout';
import { ToolVersionRows } from './ToolVersionRows';
import { GitExecutableRows } from './GitExecutableRows';
import { McpProxyStatusRow } from './McpProxyRows';

interface DiagnosticsPageProps {
  readonly memoryDiagnosticsEnabled: boolean;
  readonly memoryDiagnosticsSaving: boolean;
  readonly onMemoryDiagnosticsChange: (enabled: boolean) => void;
  readonly onBack: () => void;
  readonly children?: ReactNode;
}

export function DiagnosticsPage({
  memoryDiagnosticsEnabled,
  memoryDiagnosticsSaving,
  onMemoryDiagnosticsChange,
  onBack,
  children,
}: DiagnosticsPageProps): JSX.Element {
  const memoryDiagnosticsId = useId();
  return (
    <SettingsPage
      title="Diagnostics"
      description="Versions, memory reports and background queues."
      back={{ label: 'Advanced', onClick: onBack }}
      dataTestId="settings-tab-advanced-diagnostics"
    >
      <SettingsSection title="Memory">
        <SettingsGroup>
          <SettingsRow
            label="Memory diagnostics"
            htmlFor={memoryDiagnosticsId}
            description={`Samples ${brandText.appName}'s memory use and saves a snapshot if it nears its limit. Costs almost nothing, and reports stay on this computer.`}
            control={
              <ToggleSwitch
                id={memoryDiagnosticsId}
                checked={memoryDiagnosticsEnabled}
                label="Memory diagnostics"
                onChange={onMemoryDiagnosticsChange}
                dataTestId="settings-memory-diagnostics"
              />
            }
          />
          <MemoryReportRow
            enabled={memoryDiagnosticsEnabled}
            saving={memoryDiagnosticsSaving}
          />
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title="Status">
        <SettingsGroup>
          <GitExecutableRows />
          <McpProxyStatusRow />
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection
        title="Versions"
        dataTestId="settings-dependency-versions"
      >
        <SettingsGroup>
          <ToolVersionRows />
        </SettingsGroup>
      </SettingsSection>

      <CodeGraphGenerationQueue />
      {children}
    </SettingsPage>
  );
}
