import type { JSX } from 'react';
import { LINEAR_ISSUE_TRACKER } from '@canopy/protocol/issue-trackers';
import { brandText } from '@/lib/brand';
import { IssueTrackerAgentAccessSection } from './issue-tracker/IssueTrackerAgentAccessSection';
import { LINEAR_MCP_SERVER } from './issue-tracker/issue-tracker-agent-access';
import { LinearKeyRow } from './LinearKeyRow';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';

export function LinearTab(): JSX.Element {
  return (
    <SettingsPage title="Linear" dataTestId="settings-tab-linear">
      <SettingsSection
        title={`${brandText.appName} access`}
        description="Uses your API key to start work from a Linear issue and link it to the branch."
        dataTestId="settings-linear-key-section"
      >
        <SettingsGroup>
          <LinearKeyRow />
        </SettingsGroup>
      </SettingsSection>
      <IssueTrackerAgentAccessSection
        provider={LINEAR_ISSUE_TRACKER}
        mcp={LINEAR_MCP_SERVER}
      />
    </SettingsPage>
  );
}
