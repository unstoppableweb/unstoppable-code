import { useEffect, useRef, useState, type JSX } from 'react';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import { pluginHarnessLabel } from '@canopy/plugin-interop/harness-support';
import { toAppError } from '@canopy/protocol/app-errors';
import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';
import { MCP_INSTALL_HARNESSES } from '@canopy/protocol/mcp-servers';
import type { HarnessCompatibilityHarness } from '@canopy/protocol/plugins';
import { CURATED_MCP_TRY_IT_SOURCE_ID } from '@canopy/protocol/try-it';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import { IssueTrackerAgentAccessRowView } from '@canopy/ui-app/issue-trackers';
import type { ProviderStatusDotTone } from '@canopy/ui-shared/components';
import { mcpAuthConnectLabel } from '@canopy/ui-shared/lib/mcp-card-display';
import { selectedMcpNavigation } from '@/components/mcp/selectedMcpNavigation';
import { useTryItAccount } from '@/hooks/useCanopyCloudConnected';
import {
  inlineFailure,
  inlineFailureReason,
  inlineFailureText,
  type InlineFailure,
} from '@/lib/inline-app-error';
import {
  startTryItChat,
  TryItStageCancelledError,
  type TryItChatRequest,
} from '@/lib/tryItChat';
import { tryItStagedMessage } from '@/lib/tryItStage';
import { useGitHubStore } from '@/stores/githubStore';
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
  readonly connects?: true;
  readonly fromCatalog?: boolean;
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

function catalogPage(mcp: IssueTrackerMcpServer): PluginsNavigationIntent {
  return { kind: 'entry-detail', entryId: `mcp-catalog:${mcp.curatedKey}` };
}

async function catalogLists({
  curatedKey,
}: IssueTrackerMcpServer): Promise<boolean> {
  const listed = await window.mcpServers.listCurated();
  if (listed.servers.some(({ key }) => key === curatedKey)) return true;
  const refreshed = await window.mcpServers.refreshCurated();
  return refreshed.servers.some(({ key }) => key === curatedKey);
}

function harnessNames(
  harnesses: readonly HarnessCompatibilityHarness[],
): string {
  const labels = harnesses.map(pluginHarnessLabel);
  if (labels.length <= 2) return labels.join(' and ');
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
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
        description:
          access.harnesses.length === MCP_INSTALL_HARNESSES.length
            ? `Connected. Agents can ${use}.`
            : `Connected for ${harnessNames(access.harnesses)}. Agents can ${use}.`,
        action: 'Manage',
        navigation: serverPage(mcp, access.servers[0]),
      };
    case 'partial':
      return {
        tone: 'limited',
        description: `Connected for ${harnessNames(access.harnesses)} only. Connect ${mcp.label} for ${harnessNames(access.uncovered)} too. Your current connection stays as it is.`,
        action: 'Connect',
        navigation: access.next
          ? serverPage(mcp, access.next)
          : catalogPage(mcp),
        connects: true,
        fromCatalog: access.next === null,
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
        connects: true,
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
        navigation: catalogPage(mcp),
        connects: true,
        fromCatalog: true,
      };
    case 'unread':
      return {
        tone: null,
        description: `Lets agents ${use}.`,
        action: 'Manage',
        navigation: searchFor(mcp),
        fromCatalog: true,
      };
    case 'unknown':
      return {
        tone: null,
        description: `Lets agents ${use}.`,
        action: 'Manage',
        navigation: serverPage(mcp, access.server),
      };
  }
}

function starterSelections(
  servers: readonly DetectedMcpServerInfo[],
): NonNullable<TryItChatRequest['runtimeSelections']> {
  return {
    skillRefs: [],
    pluginRefs: servers.flatMap(({ source, marketplaceId, pluginName }) =>
      source === 'plugin' && marketplaceId && pluginName
        ? [{ marketplaceId, pluginName }]
        : [],
    ),
    mcpServerRefs: servers.flatMap(({ source, serverId, configId }) =>
      source !== 'plugin' && serverId && configId
        ? [{ serverId, configId }]
        : [],
    ),
  };
}

export function IssueTrackerAgentAccessSection({
  provider,
  mcp,
}: {
  readonly provider: AgentAccessProvider;
  readonly mcp: IssueTrackerMcpServer;
}): JSX.Element {
  const access = useIssueTrackerAgentAccess(mcp);
  const { accountId } = useTryItAccount();
  const loginEnded = useNavigationStore((state) => state.settingsLoginEnded);
  const [starting, setStarting] = useState(false);
  const [startFailure, setStartFailure] = useState<InlineFailure | null>(null);
  const [opening, setOpening] = useState(false);
  const [openFailure, setOpenFailure] = useState<{
    readonly failure: InlineFailure;
    readonly view: AgentAccessView;
  } | null>(null);
  const view =
    access.kind === 'unread' && openFailure
      ? openFailure.view
      : agentAccessView(provider, mcp, access);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const openPage = (): void => {
    const { navigation } = view;
    const store = useNavigationStore.getState();
    store.closeSettings();
    store.openPluginsNavigation(
      navigation.kind === 'entry-detail'
        ? {
            ...navigation,
            ...(view.connects ? { intent: 'connect' } : {}),
            from: {
              kind: 'settings',
              section: mcp.settingsSection,
              label: `${provider.label} settings`,
              scrollTo: `settings-${provider.id}-agent-access`,
              ...(view.connects ? { onceConnected: mcp.curatedKey } : {}),
            },
          }
        : navigation,
    );
  };
  const openFromCatalog = async (): Promise<void> => {
    setOpening(true);
    const copy = `Couldn't load ${mcp.label} setup.`;
    try {
      const listed = await catalogLists(mcp);
      if (!mounted.current) return;
      setOpenFailure(listed ? null : { failure: { error: copy }, view });
      if (listed) openPage();
    } catch (error) {
      const appError = toAppError(resolveClientAppError(error));
      setOpenFailure({
        failure: appError ? inlineFailure(appError, copy) : { error: copy },
        view,
      });
    } finally {
      setOpening(false);
    }
  };
  const start = async (
    servers: readonly DetectedMcpServerInfo[],
    account: string,
  ): Promise<void> => {
    setStarting(true);
    setStartFailure(null);
    const name = `${mcp.label} MCP server`;
    try {
      const result = await startTryItChat({
        accountId: account,
        capability: {
          kind: 'mcp',
          sourceId: CURATED_MCP_TRY_IT_SOURCE_ID,
          catalogId: mcp.curatedKey,
          name,
        },
        prompt: mcp.starterPrompt,
        runtimeSelections: starterSelections(servers),
      });
      useNavigationStore.getState().closeSettings();
      if (result !== 'joined')
        useGitHubStore
          .getState()
          .addToast(tryItStagedMessage(name), 'success', undefined, {
            forceInApp: true,
            suppressOsNotification: true,
          });
    } catch (error) {
      if (error instanceof TryItStageCancelledError) return;
      const copy = "Couldn't open the chat. Try again.";
      const appError = toAppError(resolveClientAppError(error));
      setStartFailure(
        appError ? inlineFailure(appError, copy) : { error: copy },
      );
    } finally {
      setStarting(false);
    }
  };
  const failure = inlineFailureText(startFailure);
  const shownOpenFailure = view.fromCatalog
    ? (openFailure?.failure ?? null)
    : null;
  const openFailureText = inlineFailureText(shownOpenFailure);
  const onStart =
    access.kind === 'connected' && accountId !== null
      ? (): void => void start(access.servers, accountId)
      : undefined;
  return (
    <SettingsSection
      title="Agent access"
      description={`Uses ${mcp.label}’s MCP server, which has its own login.`}
      dataTestId={`settings-${provider.id}-agent-section`}
    >
      <SettingsGroup>
        <IssueTrackerAgentAccessRowView
          provider={provider}
          serverName={mcp.label}
          tone={view.tone}
          description={view.description}
          action={view.action}
          onOpen={
            view.fromCatalog ? (): void => void openFromCatalog() : openPage
          }
          opening={opening}
          openFailure={
            openFailureText === null
              ? null
              : {
                  message: openFailureText,
                  details: inlineFailureReason(shownOpenFailure),
                  errorSource: `settings-${provider.id}-agent-access-open`,
                }
          }
          loginEnded={
            loginEnded?.curatedKey === mcp.curatedKey && view.connects
              ? {
                  message: loginEnded.reason,
                  errorSource: `settings-${provider.id}-agent-access-login`,
                }
              : null
          }
          starter={
            onStart && {
              prompt: mcp.starterPrompt,
              busy: starting,
              onStart,
            }
          }
          failure={
            failure === null
              ? null
              : {
                  message: failure,
                  details: inlineFailureReason(startFailure),
                  errorSource: `settings-${provider.id}-agent-access-start`,
                }
          }
        />
      </SettingsGroup>
    </SettingsSection>
  );
}
