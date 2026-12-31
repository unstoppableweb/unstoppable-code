import { isAntigravityHarnessReleased } from '@/lib/antigravity-settings';
import { GoogleSubscriptionConnection } from './GoogleSubscriptionConnection';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { CopilotConnection } from './CopilotConnection';
import { OpenCodeConnection } from './OpenCodeConnection';
import { CursorConnection } from './CursorConnection';
import { AccountProxyProviderDialog } from './account-proxy/AccountProxyTab';
import { CursorApprovalCheck } from './CursorApprovalCheck';
import {
  Fragment,
  type JSX,
  type ReactNode,
  Suspense,
  lazy,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ProviderSignInRow,
  type CopilotRowActivity,
} from '@canopy/ui-app/harness-setup';
import { useCloudAccountAvailable } from '@/lib/cloud-account';
import {
  DelayedLoadingPlaceholder,
  SettingsButtonRow,
  SettingsMarkLabel,
  Skeleton,
} from '@canopy/ui-shared/components';
import { Network, OllamaIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useDesktopProviderSignIn } from '@/components/auth/useDesktopProviderSignIn';
import {
  ACCOUNT_PROXY_PAGE_DESCRIPTION,
  ACCOUNT_PROXY_SETTINGS_TITLE,
} from './account-proxy/accountProxyCopy';
import { ProviderDialog, ProviderDialogRow } from './ProviderDialogRow';
import { useSettingsRowDialog } from './useSettingsRowDialog';
import {
  gatewayReadinessId,
  useGatewayKeyReadiness,
  useOfferedProviders,
  type ProviderConnections,
} from './useProviderConnections';
import { useMultipleAiGateways } from '@/hooks/useMultipleAiGateways';
import { GrokUnifyRow } from './GrokUnifyRow';
import { ProviderCarryoverNote } from './ProviderCarryoverNote';
import { CanopyCloudAccountSection } from './CanopyCloudAccountSection';
import { ModelGatewayCredentialSection } from './ModelGatewayCredentialSection';
import {
  orderGatewaysForContext,
  useOrgModelGatewayList,
  useOrgModelGateways,
  usePersonalModelGateway,
  usePersonalModelGatewayList,
} from '@/hooks/useOrgModelGateway';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { useHostedSettingsAvailable } from './hosted/hosted-settings-availability';
import { ClaudeProviderCard } from './ClaudeTab';
import { CodexProviderCard } from './CodexTab';
import { OllamaConnectRow } from './OllamaConnectRow';
import { OllamaProviderCard } from './OllamaTab';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';

const AiGatewayDialog = lazy(() =>
  import('./hosted/AiGatewayDialog').then((module) => ({
    default: module.AiGatewayDialog,
  })),
);

const CLAUDE_ROW_TARGETS = [
  'settings-claude-max-turns',
  'claude-mods-kill-switch',
  'settings-claude-prevent-native-caffeinate',
  'settings-claude-default-chat-mode',
  'settings-claude-background-processes-mode',
] as const;
const CODEX_ROW_TARGETS = [
  'settings-codex-fast-mode-default',
  'settings-codex-context-window-default',
  'settings-codex-subagents',
  'settings-codex-max-concurrent-subagents',
] as const;
const OLLAMA_ROW_TARGETS = [
  'ollama-setup',
  'ollama-port-input',
  'ollama-model-list',
] as const;
const ACCOUNT_PROXY_ROW_TARGETS = ['settings-account-proxy-section'] as const;

interface ProviderEntries {
  readonly entries: readonly ProviderEntry[];
  readonly pending: boolean;
  readonly expectedRows: number;
}

interface ProviderEntry {
  readonly id: string;
  readonly connected: boolean | undefined;
  readonly row: JSX.Element;
  readonly dialog?: ReactNode;
}

function useSignInProviderEntry(
  provider: 'claude' | 'codex',
  connected: boolean | undefined,
  settings: JSX.Element,
): ProviderEntry {
  const { status, detail, refreshKey, openSignIn, signInModal } =
    useDesktopProviderSignIn(provider);
  const claude = provider === 'claude';
  const dataTestId = `settings-provider-${provider}`;
  const dialog = useSettingsRowDialog(
    claude ? CLAUDE_ROW_TARGETS : CODEX_ROW_TARGETS,
  );
  return {
    id: provider,
    connected,
    row: (
      <ProviderSignInRow
        key={provider}
        provider={provider}
        status={status}
        detail={detail}
        onSignIn={openSignIn}
        onOpenSettings={dialog.show}
        dataTestId={dataTestId}
      />
    ),
    dialog: (
      <>
        {dialog.open ? (
          <ProviderDialog
            title={claude ? 'Claude' : 'Codex'}
            dataTestId={dataTestId}
            onClose={dialog.hide}
          >
            <ProviderCarryoverNote
              provider={provider}
              enabled={status?.authenticated === true}
              refreshKey={refreshKey}
            />
            {settings}
          </ProviderDialog>
        ) : null}
        {signInModal}
      </>
    ),
  };
}

function useGatewayEntries(
  hostedSettingsAvailable: boolean,
  onSetUp: () => void,
): readonly ProviderEntry[] {
  const multiple = useMultipleAiGateways();
  const orgGatewayDefaults = useOrgModelGateways();
  const orgGatewayList = useOrgModelGatewayList();
  const personalGateway = usePersonalModelGateway();
  const personalGatewayList = usePersonalModelGatewayList();
  const scopingContext = useSidebarScopingContext();
  const selectedOrganizationId =
    scopingContext?.kind === 'organization'
      ? scopingContext.organizationId
      : undefined;
  const personalGateways = multiple
    ? personalGatewayList
    : personalGateway
      ? [personalGateway]
      : [];
  const orgGateways = multiple ? orgGatewayList : orgGatewayDefaults;
  const gateways = useMemo(
    () => [
      ...personalGateways,
      ...orderGatewaysForContext(orgGateways ?? [], selectedOrganizationId),
    ],
    [orgGateways, personalGateways, selectedOrganizationId],
  );
  const ready = useGatewayKeyReadiness(gateways);
  const addRow: ProviderEntry = {
    id: 'gateway-setup',
    connected: false,
    row: (
      <SettingsButtonRow
        key="gateway-setup"
        trailing="add"
        data-testid="settings-ai-gateway-setup"
        aria-haspopup="dialog"
        onClick={onSetUp}
        label={
          <SettingsMarkLabel
            mark={<Network size="md" className="shrink-0 fg-primary" />}
            title="AI gateway"
            subtitle={
              multiple && personalGateways.length > 0
                ? 'Add another gateway, such as OpenRouter or LiteLLM.'
                : 'Use models through your own gateway.'
            }
          />
        }
      />
    ),
  };
  if (gateways.length > 0)
    return [
      ...gateways.map((gateway) => ({
        id: `gateway:${gatewayReadinessId(gateway)}`,
        connected: ready[gatewayReadinessId(gateway)],
        row: (
          <ModelGatewayCredentialSection
            key={gatewayReadinessId(gateway)}
            gateway={gateway}
            personal={personalGateways.includes(gateway)}
          />
        ),
      })),
      ...(multiple && hostedSettingsAvailable ? [addRow] : []),
    ];
  if (!hostedSettingsAvailable) return [];
  return [addRow];
}

type CopilotEntry = ProviderConnections['copilot'];

function useSteadyCopilot(
  live: CopilotEntry,
  readAgain: () => void,
): {
  readonly copilot: CopilotEntry;
  readonly onActivity: (activity: CopilotRowActivity) => void;
} {
  const [held, setHeld] = useState<{
    readonly copilot: CopilotEntry;
    readonly until: CopilotEntry | 'inactive';
  }>();
  const holding =
    held !== undefined &&
    (held.until === 'inactive' || live === undefined || live === held.until);
  useEffect(() => {
    if (!holding) setHeld(undefined);
  }, [holding]);
  const copilot = holding ? held.copilot : live;
  return {
    copilot,
    onActivity: (activity): void => {
      setHeld({ copilot, until: activity === 'active' ? 'inactive' : live });
      if (activity === 'settled') readAgain();
    },
  };
}

function useProviderEntries(
  hostedSettingsAvailable: boolean,
  onSetUpGateway: () => void,
): ProviderEntries {
  const { connections, offered } = useOfferedProviders();
  const antigravityReleased = useFeatureFlagsStore(
    isAntigravityHarnessReleased,
  );
  const gateways = useGatewayEntries(hostedSettingsAvailable, onSetUpGateway);
  const claude = useSignInProviderEntry(
    'claude',
    connections.claude,
    <ClaudeProviderCard />,
  );
  const codex = useSignInProviderEntry(
    'codex',
    connections.codex,
    <CodexProviderCard />,
  );
  const ollamaDialog = useSettingsRowDialog(OLLAMA_ROW_TARGETS);
  const accountProxyDialog = useSettingsRowDialog(ACCOUNT_PROXY_ROW_TARGETS);

  const { copilot, onActivity: onCopilotActivity } = useSteadyCopilot(
    offered.copilot ? connections.copilot : undefined,
    connections.readCopilot,
  );
  const entries: ProviderEntry[] = [claude, codex];
  if (offered.cursor && connections.cursor) {
    entries.push(
      {
        id: 'cursor',
        connected: connections.cursor.connected,
        row: (
          <CursorConnection
            key="cursor"
            hostStatus={connections.cursor.status}
          />
        ),
      },
      {
        id: 'grok',
        connected: false,
        row: <GrokUnifyRow key="grok" />,
      },
    );
  }
  if (copilot) {
    entries.push({
      id: 'copilot',
      connected: copilot.connected,
      row: (
        <CopilotConnection
          key="copilot"
          hostStatus={copilot.status}
          onActivity={onCopilotActivity}
        />
      ),
    });
  }
  if (offered.opencode && connections.opencode) {
    entries.push({
      id: 'opencode',
      connected: connections.opencode.connected,
      row: (
        <OpenCodeConnection
          key="opencode"
          hostStatus={connections.opencode.status}
        />
      ),
    });
  }
  if (offered.antigravity) {
    entries.push({
      id: 'antigravity',
      connected: connections.antigravity,
      row: (
        <GoogleSubscriptionConnection
          key="antigravity"
          preview={!antigravityReleased}
          initial={connections.antigravityRead}
        />
      ),
    });
  }
  if (offered.ollama) {
    entries.push({
      id: 'ollama',
      connected: connections.ollama,
      row:
        connections.ollama === false ? (
          <OllamaConnectRow
            key="ollama"
            hostState={connections.ollamaState}
            onOpenSettings={ollamaDialog.show}
          />
        ) : (
          <ProviderDialogRow
            key="ollama"
            mark={<OllamaIcon size="md" className="shrink-0 fg-primary" />}
            title="Ollama"
            subtitle="Models that run on this computer."
            dataTestId="settings-provider-ollama"
            onOpen={ollamaDialog.show}
          />
        ),
      dialog: ollamaDialog.open ? (
        <ProviderDialog
          title="Ollama"
          dataTestId="settings-provider-ollama"
          onClose={ollamaDialog.hide}
        >
          <OllamaProviderCard />
        </ProviderDialog>
      ) : null,
    });
  }
  if (offered.accountProxy) {
    entries.push({
      id: 'account-proxy',
      connected: connections.accountProxy,
      row: (
        <ProviderDialogRow
          key="account-proxy"
          mark={<Network size="md" className="shrink-0 fg-primary" />}
          title={ACCOUNT_PROXY_SETTINGS_TITLE}
          subtitle={ACCOUNT_PROXY_PAGE_DESCRIPTION}
          trailing={connections.accountProxy ? 'open' : 'add'}
          dataTestId="settings-provider-account-proxy"
          onOpen={accountProxyDialog.show}
        />
      ),
      dialog: accountProxyDialog.open ? (
        <AccountProxyProviderDialog
          dataTestId="settings-provider-account-proxy"
          onClose={accountProxyDialog.hide}
        />
      ) : null,
    });
  }
  entries.push(...gateways);
  return {
    entries,
    pending:
      connections.pending ||
      entries.some((entry) => entry.connected === undefined),
    expectedRows: entries.length + connections.unreadRows,
  };
}

const SETTLE_DEADLINE_MS = 1500;

function useListsShown(pending: boolean): boolean {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!pending) return undefined;
    const timer = window.setTimeout(() => {
      setExpired(true);
    }, SETTLE_DEADLINE_MS);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [pending]);
  const shown = useRef(false);
  if (!pending || expired) shown.current = true;
  return shown.current;
}

const SAMPLE_PROVIDERS = [
  { title: 'Provider', subtitle: 'name@example.com · Plan name' },
  { title: 'Provider name', subtitle: 'What this provider runs and bills.' },
] as const;

const noop = (): void => undefined;

function ProvidersLoading({ rows }: { readonly rows: number }): JSX.Element {
  const lists = [Math.min(2, rows), Math.max(1, rows - 2)];
  return (
    <div data-testid="settings-providers-loading">
      <DelayedLoadingPlaceholder>
        <Skeleton
          loading
          label="Loading providers"
          testId="settings-skeleton-providers"
          className="w-full"
        >
          <div className="flex flex-col gap-10">
            {lists.map((count, list) => (
              <SettingsSection key={list} title="Connected">
                <SettingsGroup>
                  {Array.from({ length: count }, (_, index) => {
                    const sample =
                      SAMPLE_PROVIDERS[index % SAMPLE_PROVIDERS.length] ??
                      SAMPLE_PROVIDERS[0];
                    return (
                      <SettingsButtonRow
                        key={index}
                        trailing="open"
                        onClick={noop}
                        label={
                          <SettingsMarkLabel
                            mark={null}
                            title={sample.title}
                            subtitle={sample.subtitle}
                          />
                        }
                      />
                    );
                  })}
                </SettingsGroup>
              </SettingsSection>
            ))}
          </div>
        </Skeleton>
      </DelayedLoadingPlaceholder>
    </div>
  );
}

export function AccountTab(): JSX.Element {
  const hostedSettingsAvailable = useHostedSettingsAvailable();
  const cloudAccountAvailable = useCloudAccountAvailable();
  const [gatewayDialogOpen, setGatewayDialogOpen] = useState(false);
  const { entries, pending, expectedRows } = useProviderEntries(
    hostedSettingsAvailable,
    () => setGatewayDialogOpen(true),
  );
  const connected = entries.filter((entry) => entry.connected === true);
  const notConnected = entries.filter((entry) => entry.connected === false);
  const shown = useListsShown(pending);
  const [waited] = useState(!shown);

  return (
    <SettingsPage title="Providers" dataTestId="settings-tab-account">
      <div data-testid="settings-providers" className="contents">
        {shown ? (
          <div
            className={`flex flex-col gap-10${waited ? ' animate-fade-in' : ''}`}
          >
            {connected.length > 0 ? (
              <SettingsSection
                title="Connected"
                dataTestId="settings-providers-connected"
              >
                <SettingsGroup rowEnterMotion>
                  {connected.map((entry) => entry.row)}
                </SettingsGroup>
              </SettingsSection>
            ) : null}
            {notConnected.length > 0 ? (
              <SettingsSection
                title="Available"
                dataTestId="settings-providers-not-connected"
              >
                <SettingsGroup rowEnterMotion>
                  {notConnected.map((entry) => entry.row)}
                </SettingsGroup>
              </SettingsSection>
            ) : null}
          </div>
        ) : (
          <ProvidersLoading rows={expectedRows} />
        )}
      </div>
      {shown
        ? entries.map((entry) =>
            entry.dialog !== undefined && entry.connected !== undefined ? (
              <Fragment key={entry.id}>{entry.dialog}</Fragment>
            ) : null,
          )
        : null}
      {gatewayDialogOpen ? (
        <Suspense fallback={null}>
          <AiGatewayDialog onClose={(): void => setGatewayDialogOpen(false)} />
        </Suspense>
      ) : null}
      <CursorApprovalCheck collapsible />

      {!hostedSettingsAvailable && cloudAccountAvailable && (
        <SettingsSection title="Account">
          <SettingsGroup>
            <CanopyCloudAccountSection />
          </SettingsGroup>
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
