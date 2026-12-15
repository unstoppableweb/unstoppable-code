import type { JSX } from 'react';
import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import {
  Button,
  ProviderRowLabel,
  ProviderStatusDot,
  type ProviderStatusDotTone,
} from '@canopy/ui-shared/components';
import { mcpAuthConnectLabel } from '@canopy/ui-shared/lib/mcp-card-display';
import { selectedMcpNavigation } from '@/components/mcp/selectedMcpNavigation';
import {
  useNavigationStore,
  type PluginsNavigationIntent,
} from '@/stores/navigationStore';
import { brandText } from '@/lib/brand';
import { LinearKeyRow } from './LinearKeyRow';
import {
  LINEAR_CURATED_KEY,
  type LinearAgentAccess,
} from './linear-agent-access';
import { useLinearAgentAccess } from './useLinearAgentAccess';
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsSection,
} from './SettingsLayout';

interface AgentAccessView {
  /** No dot until the state is read, so the row never flashes a wrong one. */
  readonly tone: ProviderStatusDotTone | null;
  readonly description: string;
  readonly action: string;
  readonly navigation: PluginsNavigationIntent;
}

/** Customize's search for Linear, when no server answers for it. */
const LINEAR_SEARCH: PluginsNavigationIntent = {
  kind: 'discovery',
  searchQuery: 'Linear',
};

/** The server's own page in Customize, or the Linear search without one. */
function serverPage(
  server: DetectedMcpServerInfo | null,
): PluginsNavigationIntent {
  return (server && selectedMcpNavigation(server, false)) ?? LINEAR_SEARCH;
}

function agentAccessView(access: LinearAgentAccess): AgentAccessView {
  switch (access.kind) {
    case 'connected':
      return {
        tone: 'connected',
        description:
          'Connected. Agents can read and update your Linear issues.',
        action: 'Manage',
        navigation: serverPage(access.server),
      };
    case 'sign-in': {
      const { authStatus, canRefresh } = access.server;
      // Undefined when the server's login need is unknown: it may need none,
      // so the row asks to connect it rather than to log in.
      const connectLabel = mcpAuthConnectLabel(authStatus, canRefresh);
      return {
        tone:
          authStatus === 'error' || authStatus === 'expired'
            ? 'failed'
            : 'signed-out',
        description:
          connectLabel === undefined
            ? 'Not connected. Connect it so agents can read and update your Linear issues.'
            : 'Not connected. Log in so agents can read and update your Linear issues.',
        action: connectLabel ?? 'Connect',
        navigation: serverPage(access.server),
      };
    }
    case 'off':
      return {
        tone: 'idle',
        description: `Not connected. It’s turned off in ${CUSTOMIZE_LABEL}.`,
        action: 'Manage',
        navigation: serverPage(access.server),
      };
    case 'missing':
      return {
        tone: 'signed-out',
        description:
          'Not connected. Add it so agents can read and update your Linear issues.',
        action: 'Set up',
        navigation: {
          kind: 'entry-detail',
          entryId: `mcp-catalog:${LINEAR_CURATED_KEY}`,
        },
      };
    case 'unknown':
      return {
        tone: null,
        description: 'Lets agents read and update your Linear issues.',
        action: 'Manage',
        navigation: LINEAR_SEARCH,
      };
  }
}

/**
 * Linear's MCP server for agents. Its connection and sign-in live in
 * Customize, which the row's button opens on the server's own page; the row
 * says whether agents can reach Linear through it.
 */
function LinearAgentAccessRow(): JSX.Element {
  const view = agentAccessView(useLinearAgentAccess());
  const open = (): void => {
    const navigation = useNavigationStore.getState();
    navigation.closeSettings();
    navigation.openPluginsNavigation(view.navigation);
  };
  return (
    <SettingsRow
      dataTestId="settings-linear-agent-access"
      label={
        <ProviderRowLabel
          name="Linear MCP server"
          status={
            view.tone ? (
              <ProviderStatusDot
                tone={view.tone}
                data-testid="settings-linear-agent-access-status"
              />
            ) : undefined
          }
        />
      }
      description={view.description}
      control={
        <Button
          size="compact"
          variant="secondary"
          onClick={open}
          data-testid="settings-linear-agent-access-open"
        >
          {view.action}
        </Button>
      }
    />
  );
}

/**
 * Settings › Linear: the two ways Linear is used, each needing its own
 * connection. The API key lets this app list issues when work starts and
 * link them to branches; Linear's MCP server lets agents read and update
 * issues in chats. The key is stored on this computer, so the tab is local
 * in every layout.
 */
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
      <SettingsSection
        title="Agent access"
        description="Uses Linear’s MCP server, which has its own sign-in."
        dataTestId="settings-linear-agent-section"
      >
        <SettingsGroup>
          <LinearAgentAccessRow />
        </SettingsGroup>
      </SettingsSection>
    </SettingsPage>
  );
}
