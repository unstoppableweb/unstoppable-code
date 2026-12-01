import { isAntigravityHarnessReleased } from '@/lib/antigravity-settings';
import { GoogleSubscriptionConnection } from './GoogleSubscriptionConnection';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { isCursorHarnessReleased } from '@/lib/cursor-settings';
import { isCopilotHarnessReleased } from '@/lib/copilot-settings';
import { isOpenCodeHarnessReleased } from '@/lib/opencode-settings';
import { CopilotConnection } from './CopilotConnection';
import { OpenCodeConnection } from './OpenCodeConnection';
import { CursorConnection } from './CursorConnection';
import { AccountProxyProviderSections } from './account-proxy/AccountProxyTab';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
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
import { ProviderAuthPanel } from '@/components/auth/ProviderAuthPanel';
import { ProviderSignInRow } from '@canopy/ui-app/harness-setup';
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
  useGatewayKeyReadiness,
  useOfferedProviders,
} from './useProviderConnections';
import { GrokUnifyRow } from './GrokUnifyRow';
import { ProviderCarryoverNote } from './ProviderCarryoverNote';
import { CanopyCloudAccountSection } from './CanopyCloudAccountSection';
import { ModelGatewayCredentialSection } from './ModelGatewayCredentialSection';
import {
  orderGatewaysForContext,
  useOrgModelGateways,
  usePersonalModelGateway,
} from '@/hooks/useOrgModelGateway';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { LinearKeyRow } from './LinearKeyRow';
import { useHostedSettingsAvailable } from './hosted/hosted-settings-availability';
import { ClaudeProviderCard } from './ClaudeTab';
import { CodexProviderCard } from './CodexTab';
import { OllamaConnectRow } from './OllamaConnectRow';
import { OllamaProviderCard } from './OllamaTab';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';

// The gateway editor and the hosted pages it reads through load with the
// dialog, not with the Providers page.
const AiGatewayDialog = lazy(() =>
  import('./hosted/AiGatewayDialog').then((module) => ({
    default: module.AiGatewayDialog,
  })),
);

/** Rows inside each provider's dialog that Settings search can open. */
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

/** The page's providers, and whether any of their reads is still out. */
interface ProviderEntries {
  readonly entries: readonly ProviderEntry[];
  readonly pending: boolean;
  /** About how many rows the page will show, for its skeleton. */
  readonly expectedRows: number;
}

/** One provider's row and which of the page's two lists it belongs in. */
interface ProviderEntry {
  readonly id: string;
  /** `undefined` while its connection has not been read: it shows in neither. */
  readonly connected: boolean | undefined;
  readonly row: JSX.Element;
  /**
   * What the row opens: the provider's settings, its sign-in. The page
   * renders it outside its two lists and holds whether it is open. A row is
   * mounted again when its provider changes lists, and a dialog inside the
   * row would close, with everything typed in it, on the Connect, Disconnect
   * or sign-in that happened in it.
   */
  readonly dialog?: ReactNode;
}

/**
 * Claude's or Codex's entry: on the row, the account and plan it is signed in
 * with and Sign in or Change account; behind the row, the provider's settings
 * in a dialog. The dialog holds settings only, under one line that says what
 * carries over from the provider's own setup. The sign-in is the page's too:
 * it reads the status again every few seconds, and the row changes lists on
 * the first read that says signed in, which can come before it has closed.
 */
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

/**
 * The AI gateways, as entries: your own first, then each organization's, the
 * selected one first. A gateway is connected once this computer holds a
 * working key for it. Without a gateway, a row that offers to set one up on
 * your account; with no hosted account to set it up on, nothing.
 */
function useGatewayEntries(
  hostedSettingsAvailable: boolean,
  onSetUp: () => void,
): readonly ProviderEntry[] {
  // Org gateways are delivered by the cloud account read, and the key rows
  // sit with the providers: the policy arrives and the field to satisfy it is
  // right there.
  const orgGateways = useOrgModelGateways();
  const personalGateway = usePersonalModelGateway();
  const scopingContext = useSidebarScopingContext();
  const selectedOrganizationId =
    scopingContext?.kind === 'organization'
      ? scopingContext.organizationId
      : undefined;
  const gateways = useMemo(
    () => [
      // Your own AI gateway leads: it is the gateway you set up.
      ...(personalGateway ? [personalGateway] : []),
      ...orderGatewaysForContext(orgGateways ?? [], selectedOrganizationId),
    ],
    [orgGateways, personalGateway, selectedOrganizationId],
  );
  const ready = useGatewayKeyReadiness(gateways);
  if (gateways.length > 0)
    return gateways.map((gateway) => ({
      id: `gateway:${gateway.organizationId}`,
      connected: ready[gateway.organizationId],
      row: (
        <ModelGatewayCredentialSection
          key={gateway.organizationId}
          gateway={gateway}
          personal={gateway === personalGateway}
        />
      ),
    }));
  if (!hostedSettingsAvailable) return [];
  return [
    {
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
              subtitle="Use models through your own gateway."
            />
          }
        />
      ),
    },
  ];
}

/**
 * Every provider this app can run, in the page's order, each with the list
 * it belongs in: Claude and Codex, then Cursor (with Grok, which reaches
 * this app through a Cursor sign-in), GitHub Copilot, OpenCode and
 * Antigravity while their flags are on, with the Labs badge until they are
 * released, then Ollama, the account proxy and the AI gateways. A provider
 * this computer cannot run has no entry.
 */
function useProviderEntries(
  hostedSettingsAvailable: boolean,
  onSetUpGateway: () => void,
): ProviderEntries {
  const { connections, offered } = useOfferedProviders();
  const cursorReleased = useFeatureFlagsStore(isCursorHarnessReleased);
  const copilotReleased = useFeatureFlagsStore(isCopilotHarnessReleased);
  const opencodeReleased = useFeatureFlagsStore(isOpenCodeHarnessReleased);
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

  const entries: ProviderEntry[] = [claude, codex];
  if (offered.cursor && connections.cursor) {
    entries.push(
      {
        id: 'cursor',
        connected: connections.cursor.connected,
        row: (
          <CursorConnection
            key="cursor"
            preview={!cursorReleased}
            hostStatus={connections.cursor.status}
          />
        ),
      },
      {
        id: 'grok',
        // There is no Grok connection: its plans come with a Cursor sign-in.
        connected: false,
        row: <GrokUnifyRow key="grok" preview={!cursorReleased} />,
      },
    );
  }
  // A Linux computer shows Copilot as not available yet; others show nothing.
  if (offered.copilot && connections.copilot) {
    entries.push({
      id: 'copilot',
      connected: connections.copilot.connected,
      row: (
        <CopilotConnection
          key="copilot"
          preview={!copilotReleased}
          hostStatus={connections.copilot.status}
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
          preview={!opencodeReleased}
          hostStatus={connections.opencode.status}
        />
      ),
    });
  }
  if (offered.antigravity) {
    entries.push({
      id: 'antigravity',
      connected: connections.antigravity,
      // Connected or not, Antigravity is its own row: connecting happens in
      // the row, not in a dialog.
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
      // Not set up, Ollama's row installs it in one press; set up, the row
      // opens its settings. Both open the one dialog below.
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
        <ProviderDialog
          title={ACCOUNT_PROXY_SETTINGS_TITLE}
          dataTestId="settings-provider-account-proxy"
          onClose={accountProxyDialog.hide}
        >
          <AccountProxyProviderSections />
        </ProviderDialog>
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

/**
 * How long the page waits for its slowest read before it shows the rows it
 * has. A read that answers later adds its row then, eased in.
 */
const SETTLE_DEADLINE_MS = 1500;

/**
 * Whether the lists show yet: once every read has answered, or the deadline
 * has passed. Once shown they stay, so a later read (a gateway added, a
 * provider read again) never brings the skeleton back.
 */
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

/**
 * The page's two lists while their providers are read: provider rows of the
 * real shape on sample text, which the shared skeleton measures and draws as
 * bars, so the lists that land replace it row for row. It shows after the
 * shared delay, so reads that answer at once never flash it.
 */
function ProvidersLoading({ rows }: { readonly rows: number }): JSX.Element {
  // Most accounts have a provider or two connected and the rest below.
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
                            // No sample logo: the empty column keeps its
                            // width, so the bars stand where the names land.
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

/**
 * Settings, Providers: which AI accounts run your agents, a row a provider,
 * in two lists: the providers you have connected, then the ones you have
 * not yet. Claude and Codex have their account and Change account on the
 * row and their settings in a dialog behind it. The lists show once every
 * provider has been read, all rows at once and each on what the page read,
 * so no row arrives alone, starts in one list and jumps to the other, or
 * opens on "Checking…" (Daniil, 2026-11-26). Until then a skeleton of the
 * lists holds their place; a read slower than the deadline adds its row
 * later, eased in. A row moves when its own connect or disconnect has
 * finished.
 * Without hosted account settings (a local-only build, the remote window)
 * the cloud account, GitHub and Linear rows follow, since no other page
 * shows them there.
 */
export function AccountTab(): JSX.Element {
  const cursorEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopCursorHarness.key),
  );
  const hostedSettingsAvailable = useHostedSettingsAvailable();
  // No hosted account to sign in to in a local-only build.
  const cloudAccountAvailable = useCloudAccountAvailable();
  // Held by the page, not by the row that opens it: once the gateway exists
  // that row is replaced by the gateway's own, and the dialog stays open.
  const [gatewayDialogOpen, setGatewayDialogOpen] = useState(false);
  const { entries, pending, expectedRows } = useProviderEntries(
    hostedSettingsAvailable,
    () => setGatewayDialogOpen(true),
  );
  const connected = entries.filter((entry) => entry.connected === true);
  const notConnected = entries.filter((entry) => entry.connected === false);
  const shown = useListsShown(pending);
  // Lists that took the skeleton's place fade in; lists that were there from
  // the page's first frame (a later visit) show as they are.
  const [waited] = useState(!shown);

  return (
    <SettingsPage title="Providers" dataTestId="settings-tab-account">
      {/* One row a provider: its settings open in a dialog, so the page is
          two short lists instead of every option of every provider. */}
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
                {/* A row that connects later, or whose read answered after
                    the deadline, opens into its list instead of jumping in. */}
                <SettingsGroup rowEnterMotion>
                  {connected.map((entry) => entry.row)}
                </SettingsGroup>
              </SettingsSection>
            ) : null}
            {notConnected.length > 0 ? (
              <SettingsSection
                title="Not connected"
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
      {/* What the listed rows open, here and not in the rows: a row that
          changes lists is mounted again, and its dialog must not be. */}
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
      {/* A check for this app's own development, behind one row; nothing
          while unavailable. */}
      {cursorEnabled && <CursorApprovalCheck collapsible />}

      {!hostedSettingsAvailable && cloudAccountAvailable && (
        <SettingsSection title="Account">
          <SettingsGroup>
            <CanopyCloudAccountSection />
          </SettingsGroup>
        </SettingsSection>
      )}
      {!hostedSettingsAvailable && (
        <SettingsSection title="Connections">
          <SettingsGroup>
            <ProviderAuthPanel provider="github" layout="row" />
            <LinearKeyRow />
          </SettingsGroup>
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
