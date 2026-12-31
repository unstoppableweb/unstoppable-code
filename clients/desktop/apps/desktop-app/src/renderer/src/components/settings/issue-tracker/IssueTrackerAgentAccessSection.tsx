import type { JSX } from 'react';
import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import { IssueTrackerAgentAccessRowView } from '@canopy/ui-app/issue-trackers';
import type { ProviderStatusDotTone } from '@canopy/ui-shared/components';
import { mcpAuthConnectLabel } from '@canopy/ui-shared/lib/mcp-card-display';
import { selectedMcpNavigation } from '@/components/mcp/selectedMcpNavigation';
import {
  useNavigationStore,
  type PluginsNavigationIntent,
} from '@/stores/navigationStore';
import { SettingsGroup, SettingsSection } from '../SettingsLayout';
import type {
  AgentAccess,
  IssueTrackerMcpServer,
} from './issue-tracker-agent-access';
import { useIssueTrackerAgentAccess } from './useIssueTrackerAgentAccess';

type AgentAccessProvider = Pick<IssueTrackerProviderDescriptor, 'id' | 'label'>;

interface AgentAccessView {
  readonly tone: ProviderStatusDotTone | null;
  readonly description: string;
  readonly action: string;
  readonly navigation: PluginsNavigationIntent;
}

function searchFor(mcp: IssueTrackerMcpServer): PluginsNavigationIntent {
  return { kind: 'discovery', searchQuery: mcp.label };
}

function serverPage(
  mcp: IssueTrackerMcpServer,
  server: DetectedMcpServerInfo | null,
): PluginsNavigationIntent {
  return (server && selectedMcpNavigation(server, false)) ?? searchFor(mcp);
}

function agentAccessView(
  provider: AgentAccessProvider,
  mcp: IssueTrackerMcpServer,
  access: AgentAccess,
): AgentAccessView {
  const use = `read and update your ${provider.label} issues`;
  switch (access.kind) {
    case 'connected':
      return {
        tone: 'connected',
        description: `Connected. Agents can ${use}.`,
        action: 'Manage',
        navigation: serverPage(mcp, access.server),
      };
    case 'sign-in': {
      const { authStatus, canRefresh } = access.server;
      const connectLabel = mcpAuthConnectLabel(authStatus, canRefresh);
      return {
        tone:
          authStatus === 'error' || authStatus === 'expired'
            ? 'failed'
            : 'signed-out',
        description:
          connectLabel === undefined
            ? `Not connected. Connect it so agents can ${use}.`
            : `Not connected. Log in so agents can ${use}.`,
        action: connectLabel ?? 'Connect',
        navigation: serverPage(mcp, access.server),
      };
    }
    case 'off':
      return {
        tone: 'idle',
        description: `Not connected. It’s turned off in ${CUSTOMIZE_LABEL}.`,
        action: 'Manage',
        navigation: serverPage(mcp, access.server),
      };
    case 'missing':
      return {
        tone: 'signed-out',
        description: `Not connected. Add it so agents can ${use}.`,
        action: 'Set up',
        navigation: {
          kind: 'entry-detail',
          entryId: `mcp-catalog:${mcp.curatedKey}`,
        },
      };
    case 'unknown':
      return {
        tone: null,
        description: `Lets agents ${use}.`,
        action: 'Manage',
        navigation: searchFor(mcp),
      };
  }
}

export function IssueTrackerAgentAccessSection({
  provider,
  mcp,
}: {
  readonly provider: AgentAccessProvider;
  readonly mcp: IssueTrackerMcpServer;
}): JSX.Element {
  const view = agentAccessView(provider, mcp, useIssueTrackerAgentAccess(mcp));
  const open = (): void => {
    const navigation = useNavigationStore.getState();
    navigation.closeSettings();
    navigation.openPluginsNavigation(view.navigation);
  };
  return (
    <SettingsSection
      title="Agent access"
      description={`Uses ${mcp.label}’s MCP server, which has its own sign-in.`}
      dataTestId={`settings-${provider.id}-agent-section`}
    >
      <SettingsGroup>
        <IssueTrackerAgentAccessRowView
          provider={provider}
          serverName={mcp.label}
          tone={view.tone}
          description={view.description}
          action={view.action}
          onOpen={open}
        />
      </SettingsGroup>
    </SettingsSection>
  );
}
