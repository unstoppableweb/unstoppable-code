import { type JSX, type ReactNode, useId, useState } from 'react';
import { Button, FieldButton, ToggleSwitch } from '@canopy/ui-shared';
import {
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import type {
  AccountProxyError,
  AccountProxyStatus,
} from '@canopy/desktop-shared/types/account-proxy';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  useAccountProxyLiveRefresh,
  useAccountProxyPageAvailable,
  useAccountProxyStatus,
  useAccountProxyStore,
} from '@/stores/accountProxyStore';
import {
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from '../SettingsLayout';
import { ProviderDialog } from '../ProviderDialogRow';
import { AccountProxyAccountList } from './AccountProxyAccountList';
import { ClaudeConnectorRoutingSettingNote } from '../ClaudeConnectorRoutingSettingNote';
import {
  AccountProxyAddAccount,
  AccountProxyLocalConnection,
  AccountProxyLocalSetup,
  type AccountProxyMode,
  AccountProxyModeRow,
} from './AccountProxyLocal';
import { AccountProxyErrorMessage } from './AccountProxyErrorMessage';
import { AccountProxyStrategyRow } from './AccountProxyStrategyRow';
import {
  ACCOUNT_PROXY_PAGE_DESCRIPTION,
  ACCOUNT_PROXY_SETTINGS_TITLE,
  accountProxyErrorField,
  accountProxyHost,
} from './accountProxyCopy';
import { SettingsMarkLabel, StatusLabel } from '@canopy/ui-shared/components';

function ErrorText({
  children,
  testId,
}: {
  readonly children: ReactNode;
  readonly testId: string;
}): JSX.Element {
  return <StatusLabel data-testid={testId}>{children}</StatusLabel>;
}

/**
 * What the server form is shown for: setting up a server, or entering the
 * key of the saved one (missing on this device, or Change key). What was
 * typed starts over each time the form comes back or changes purpose.
 */
type ConnectFormPurpose = 'setup' | 'key';

/** The server form's parts: its rows, its failure line, and its actions. */
interface ConnectForm {
  /** Server URL and Management key, as rows for the section's box. */
  readonly fields: JSX.Element;
  /** A failure that is not about one field, as a line under the box. */
  readonly failure: JSX.Element | null;
  /** Cancel (when it replaces a working connection) and Connect. */
  readonly actions: JSX.Element;
  readonly connecting: boolean;
}

/**
 * Server URL and management key, with Connect in the dialog's footer. A
 * failed attempt keeps the previous connection and puts the error under the
 * field it belongs to. Null while `purpose` is: the form isn't shown.
 */
function useConnectForm(
  purpose: ConnectFormPurpose | null,
  initialUrl: string,
  /** Offered when the form replaces a working connection (Change key). */
  onCancel: (() => void) | undefined,
): ConnectForm | null {
  const urlId = useId();
  const keyId = useId();
  const [shownFor, setShownFor] = useState(purpose);
  const [url, setUrl] = useState(initialUrl);
  const [key, setKey] = useState('');
  const [keyVisible, setKeyVisible] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<AccountProxyError | null>(null);
  // The form starts over when it is shown again or for another purpose, as
  // a form mounted afresh would.
  if (shownFor !== purpose) {
    setShownFor(purpose);
    setUrl(initialUrl);
    setKey('');
    setKeyVisible(false);
    setError(null);
  }
  if (purpose === null) return null;

  const field = error ? accountProxyErrorField(error.code) : null;
  const message = error ? (
    <AccountProxyErrorMessage
      code={error.code}
      host={accountProxyHost(url.includes('://') ? url : `https://${url}`)}
      version={error.code === 'too-old' ? error.message : undefined}
    />
  ) : null;

  const connect = async (): Promise<void> => {
    const accountProxy = window.api.accountProxy;
    if (!accountProxy) return;
    setConnecting(true);
    setError(null);
    try {
      const result = await accountProxy.connect({ url, managementKey: key });
      if (result.ok) {
        useAccountProxyStore.getState().setStatus(result.status);
        setKey('');
        onCancel?.();
      } else {
        setError(result.error);
      }
    } catch {
      setError({ code: 'unexpected', message: 'unexpected' });
    } finally {
      setConnecting(false);
    }
  };

  const fields = (
    <>
      <SettingsRow
        label="Server URL"
        htmlFor={urlId}
        description={
          field === 'url' && message ? (
            <ErrorText testId="account-proxy-url-error">{message}</ErrorText>
          ) : (
            'Your CLIProxyAPI server.'
          )
        }
        control={
          <SettingsTextField
            id={urlId}
            width="wide"
            value={url}
            onChange={(event): void => setUrl(event.target.value)}
            placeholder="https://proxy.example.com"
            spellCheck={false}
            autoComplete="off"
            aria-invalid={field === 'url' || undefined}
            data-testid="account-proxy-url-input"
          />
        }
      />
      <SettingsRow
        label="Management key"
        htmlFor={keyId}
        description={
          field === 'key' && message ? (
            <ErrorText testId="account-proxy-key-error">{message}</ErrorText>
          ) : (
            'Stays on this device.'
          )
        }
        control={
          // Show and Hide sit inside the field, so the key field is the URL
          // field's width and the two line up (Daniil, 2026-11-30).
          <SettingsTextField
            id={keyId}
            width="wide"
            type={keyVisible ? 'text' : 'password'}
            value={key}
            onChange={(event): void => setKey(event.target.value)}
            placeholder="Paste the key"
            autoComplete="off"
            aria-invalid={field === 'key' || undefined}
            data-testid="account-proxy-key-input"
            trailing={
              <FieldButton
                tone="ghost"
                data-settings-control="field"
                onClick={(): void => setKeyVisible((value) => !value)}
                aria-label={keyVisible ? 'Hide key' : 'Show key'}
                icon={
                  keyVisible ? (
                    <EyeOffIcon size="sm" aria-hidden />
                  ) : (
                    <EyeIcon size="sm" aria-hidden />
                  )
                }
              />
            }
          />
        }
      />
    </>
  );

  const failure =
    field === 'connection' && message ? (
      <ErrorText testId="account-proxy-connect-error">{message}</ErrorText>
    ) : null;

  const actions = (
    <>
      {onCancel ? (
        <Button
          size="compact"
          variant="secondary"
          disabled={connecting}
          onClick={onCancel}
        >
          Cancel
        </Button>
      ) : null}
      <Button
        size="compact"
        variant="primary"
        disabled={connecting || !url.trim() || !key.trim()}
        onClick={(): void => {
          void connect();
        }}
        data-testid="account-proxy-connect"
      >
        {connecting ? 'Connecting…' : 'Connect'}
      </Button>
    </>
  );

  return { fields, failure, actions, connecting };
}

function ConnectionSection({
  status,
  form,
  onChangeKey,
}: {
  readonly status: AccountProxyStatus;
  /** The key form, while the saved server's key is being entered. */
  readonly form: ConnectForm | null;
  readonly onChangeKey: () => void;
}): JSX.Element | null {
  const [disconnecting, setDisconnecting] = useState(false);
  const connection = status.connection;
  if (!connection) return null;
  if (connection.kind === 'local') {
    return <AccountProxyLocalConnection status={status} />;
  }
  const host = accountProxyHost(connection.url);
  const keyRejected =
    status.error?.code === 'unauthorized' || status.error?.code === 'blocked';
  if (form) {
    return (
      <SettingsSection
        description={
          status.state === 'needs-key'
            ? 'Add the management key to use this server on this device.'
            : undefined
        }
        dataTestId="settings-account-proxy-section"
        footer={form.failure}
      >
        <SettingsGroup dataTestId="account-proxy-connect-form">
          {form.fields}
        </SettingsGroup>
      </SettingsSection>
    );
  }
  const statusLine = status.error ? (
    <ErrorText testId="account-proxy-connection-error">
      <AccountProxyErrorMessage
        code={status.error.code}
        host={host}
        version={
          status.error.code === 'too-old' ? status.error.message : undefined
        }
      />
    </ErrorText>
  ) : (
    <>
      {status.version
        ? `Connected · version ${status.version} · `
        : 'Connected · '}
      <span className={`font-mono ${POSTHOG_REPLAY_BLOCK_CLASS}`}>{host}</span>
    </>
  );
  return (
    <SettingsSection dataTestId="settings-account-proxy-section">
      <SettingsGroup>
        <SettingsRow
          dataTestId="account-proxy-connection"
          label={
            <SettingsMarkLabel
              mark={<GlobeIcon size="md" />}
              title={<span className={POSTHOG_REPLAY_BLOCK_CLASS}>{host}</span>}
              subtitle={statusLine}
            />
          }
          control={
            <Button
              size="compact"
              disabled={disconnecting}
              data-testid="account-proxy-disconnect"
              onClick={(): void => {
                setDisconnecting(true);
                void window.api.accountProxy
                  ?.disconnect()
                  .then((next) =>
                    useAccountProxyStore.getState().setStatus(next),
                  )
                  .finally(() => setDisconnecting(false));
              }}
            >
              Disconnect
            </Button>
          }
        />
        <SettingsRow
          label="Management key"
          description={
            keyRejected
              ? 'The server rejected the saved key. Enter the current key to reconnect.'
              : 'Stays on this device.'
          }
          control={
            <Button
              size="compact"
              variant={keyRejected ? 'primary' : undefined}
              data-testid="account-proxy-change-key"
              onClick={onChangeKey}
            >
              Change key
            </Button>
          }
        />
      </SettingsGroup>
    </SettingsSection>
  );
}

function RoutingSection({
  status,
}: {
  readonly status: AccountProxyStatus;
}): JSX.Element {
  const toggleId = useId();
  const claudeToggleId = useId();
  const codexToggleId = useId();
  const [saving, setSaving] = useState(false);
  const save = (preferences: Partial<PreferencesData>): void => {
    setSaving(true);
    void window.api
      .savePreferences(preferences)
      .finally(() => setSaving(false));
  };
  const serverAffinity = status.routing?.sessionAffinity;
  const local = status.connection?.kind === 'local';
  const whose = local ? "the proxy's" : "this server's";
  // The proxy keeps a session on one account only when its own
  // `routing.session-affinity` is on; this switch decides whether this
  // device sends the session ids it keys on. With affinity off there is
  // nothing to keep, so the switch is off and explains where to change it.
  const serverKeepsSessions = serverAffinity !== false;
  const keepDescription = serverKeepsSessions
    ? 'Switches accounts only when one reaches a limit.'
    : 'Session affinity is off in the proxy. Turn it on in its config to use this.';
  return (
    <SettingsSection
      title="Proxy routing"
      description={
        local
          ? 'What goes through the proxy on this device, and how it picks an account.'
          : 'What goes through this server, and how it picks an account.'
      }
    >
      <SettingsGroup>
        <SettingsRow
          label="Claude"
          htmlFor={claudeToggleId}
          description={`Claude chats, subagents, and workflow steps on this device use ${whose} Claude accounts.`}
          control={
            <ToggleSwitch
              id={claudeToggleId}
              checked={status.routeClaude}
              disabled={saving}
              label="Use for Claude"
              dataTestId="account-proxy-route-claude-toggle"
              onChange={(next): void => save({ accountProxyRouteClaude: next })}
            />
          }
        />
        <SettingsRow
          label="Codex"
          htmlFor={codexToggleId}
          description={`Codex chats, subagents, and workflow steps on this device use ${whose} Codex accounts.`}
          control={
            <ToggleSwitch
              id={codexToggleId}
              checked={status.routeCodex}
              disabled={saving}
              label="Use for Codex"
              dataTestId="account-proxy-route-codex-toggle"
              onChange={(next): void => save({ accountProxyRouteCodex: next })}
            />
          }
        />
        <SettingsRow
          label="Keep a chat on one account"
          htmlFor={toggleId}
          description={keepDescription}
          control={
            <ToggleSwitch
              id={toggleId}
              checked={serverKeepsSessions && status.keepChatOnOneAccount}
              disabled={saving || !serverKeepsSessions}
              label="Keep a chat on one account"
              dataTestId="account-proxy-keep-chat-toggle"
              onChange={(next): void =>
                save({ accountProxyKeepChatOnOneAccount: next })
              }
            />
          }
        />
        <AccountProxyStrategyRow status={status} />
      </SettingsGroup>
    </SettingsSection>
  );
}

const SWITCH_FAILED = "Couldn't change the account proxy setting. Try again.";
const DISCONNECT_FAILED = "Couldn't disconnect the account proxy. Try again.";

/**
 * The provider-terms warning. While the proxy is off it heads the dialog,
 * so Settings search for the proxy lands on it.
 */
function TermsNotice({
  searchTarget = false,
}: {
  readonly searchTarget?: boolean;
}): JSX.Element {
  return (
    <SettingsSection
      dataTestId={searchTarget ? 'settings-account-proxy-section' : undefined}
    >
      {/* Quiet lines, not boxed notices (Daniil, 2026-11-30): the terms
          caution in the warning ink, the connectors note under it. */}
      <p className="text-caption text-pretty fg-warning">
        Using a subscription outside its provider's apps can break their terms
        and get it suspended.
      </p>
      <ClaudeConnectorRoutingSettingNote
        route="account-proxy"
        appearance="inline"
      />
    </SettingsSection>
  );
}

/**
 * Turns the proxy off without removing its connection, and back on. Shown
 * while a connection is saved; with none there is nothing to turn off. Off,
 * new turns don't route through the proxy and it is not read, so Disconnect
 * is offered here too. A turn already running on a server connection keeps
 * its route until it ends; the proxy on this device stops at once.
 */
function TurnedOnSection({
  status,
}: {
  readonly status: AccountProxyStatus;
}): JSX.Element | null {
  const toggleId = useId();
  const [saving, setSaving] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [failure, setFailure] = useState<InlineFailure | null>(null);
  // One at a time: turning the proxy on while Disconnect is still revoking
  // its key would make the connection being removed usable again.
  const busy = saving || disconnecting;
  const connection = status.connection;
  if (!connection) return null;
  const on = status.available;
  const local = connection.kind === 'local';
  const where = local ? (
    'the proxy on this device'
  ) : (
    <span className={`font-mono ${POSTHOG_REPLAY_BLOCK_CLASS}`}>
      {accountProxyHost(connection.url)}
    </span>
  );
  // Turning off stops the proxy on this device at once, ending its turns in
  // progress; a turn already running on a server keeps its route until done.
  const description = on ? (
    local ? (
      <>Turn off to stop {where} and end turns using it. Keeps its setup.</>
    ) : (
      <>Turn off to stop using {where} for new turns. Keeps its connection.</>
    )
  ) : local ? (
    <>Off. The proxy on this device is stopped, and new turns don't use it.</>
  ) : (
    <>
      Off. New turns don't use {where}; a turn already running may finish
      through it.
    </>
  );
  return (
    <SettingsSection>
      <SettingsGroup>
        <SettingsRow
          label="Use the account proxy"
          htmlFor={toggleId}
          dataTestId="account-proxy-enabled"
          description={description}
          control={
            <ToggleSwitch
              id={toggleId}
              checked={on}
              disabled={busy}
              label="Use the account proxy"
              dataTestId="account-proxy-enabled-toggle"
              onChange={(next): void => {
                setSaving(true);
                setFailure(null);
                void window.api
                  .savePreferences({
                    accountProxyEnabled: next,
                    accountProxyEnabledSetByUser: true,
                  })
                  .catch((error: unknown) => {
                    const appError = toAppError(resolveClientAppError(error));
                    setFailure(
                      appError
                        ? inlineFailure(appError, SWITCH_FAILED)
                        : { error: SWITCH_FAILED },
                    );
                  })
                  .finally(() => setSaving(false));
              }}
            />
          }
        />
        {on ? null : (
          <SettingsRow
            label="Remove the connection"
            description="Deletes its key from this device."
            control={
              <Button
                size="compact"
                disabled={busy}
                data-testid="account-proxy-disconnect-off"
                onClick={(): void => {
                  setDisconnecting(true);
                  setFailure(null);
                  void window.api.accountProxy
                    ?.disconnect()
                    .then((next) =>
                      useAccountProxyStore.getState().setStatus(next),
                    )
                    .catch((error: unknown) => {
                      const appError = toAppError(resolveClientAppError(error));
                      setFailure(
                        appError
                          ? inlineFailure(appError, DISCONNECT_FAILED)
                          : { error: DISCONNECT_FAILED },
                      );
                    })
                    .finally(() => setDisconnecting(false));
                }}
              >
                Disconnect
              </Button>
            }
          />
        )}
      </SettingsGroup>
      {failure ? (
        <DesktopErrorBanner
          errorSource="account-proxy-enabled-switch"
          className=""
          error={failure.error}
          {...(failure.details === undefined
            ? {}
            : { details: failure.details })}
          testId="account-proxy-enabled-error"
        />
      ) : null}
    </SettingsSection>
  );
}

/**
 * Turns the proxy on when the computer reports it off with no connection:
 * the user turned it off and then disconnected, or an older desktop paired
 * over Remote Control still stores the retired Labs opt-in as off. Setup is
 * refused until it is turned on.
 */
function TurnOnSection(): JSX.Element {
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<InlineFailure | null>(null);
  return (
    <SettingsSection>
      <SettingsGroup>
        <SettingsRow
          label="Turn on the account proxy"
          description="It's turned off on this computer. Turn it on to set it up."
          dataTestId="account-proxy-turn-on"
          control={
            <Button
              size="compact"
              disabled={saving}
              data-testid="account-proxy-turn-on-button"
              onClick={(): void => {
                setSaving(true);
                setFailure(null);
                void window.api
                  .savePreferences({
                    accountProxyEnabled: true,
                    accountProxyEnabledSetByUser: true,
                  })
                  .catch((error: unknown) => {
                    const appError = toAppError(resolveClientAppError(error));
                    setFailure(
                      appError
                        ? inlineFailure(appError, SWITCH_FAILED)
                        : { error: SWITCH_FAILED },
                    );
                  })
                  .finally(() => setSaving(false));
              }}
            >
              Turn on
            </Button>
          }
        />
      </SettingsGroup>
      {failure ? (
        <DesktopErrorBanner
          errorSource="account-proxy-turn-on"
          className=""
          error={failure.error}
          {...(failure.details === undefined
            ? {}
            : { details: failure.details })}
          testId="account-proxy-turn-on-error"
        />
      ) : null}
    </SettingsSection>
  );
}

/**
 * Settings, Providers: the account proxy (CAN-4019), in the dialog its
 * Providers row opens while its flag is on. It is on unless the user turned
 * it off: its connection, the accounts it shares and how it routes, or the
 * switch that turns it back on. The server form's Connect is the dialog's
 * footer action.
 */
export function AccountProxyProviderDialog({
  dataTestId,
  onClose,
}: {
  /** The opening row's test id; the dialog's is `<dataTestId>-dialog`. */
  readonly dataTestId: string;
  readonly onClose: () => void;
}): JSX.Element {
  const status = useAccountProxyStatus();
  const pageAvailable = useAccountProxyPageAvailable();
  const [mode, setMode] = useState<AccountProxyMode>('server');
  const [changingKey, setChangingKey] = useState(false);
  const local = status?.connection?.kind === 'local';
  const connected =
    status?.available === true &&
    (local || status.state === 'connected' || status.state === 'error');
  useAccountProxyLiveRefresh(connected);
  // Change key belongs to a saved server's connection: it ends with it, as
  // it did when it lived in that section.
  const serverConnection =
    status?.available === true &&
    status.state !== 'not-configured' &&
    status.connection !== null &&
    !local;
  if (changingKey && !serverConnection) setChangingKey(false);
  const shown = pageAvailable && status !== null;
  const purpose: ConnectFormPurpose | null = !shown
    ? null
    : !status.available
      ? null
      : status.state === 'not-configured'
        ? status.local.phase === 'unsupported' || mode === 'server'
          ? 'setup'
          : null
        : serverConnection && (changingKey || status.state === 'needs-key')
          ? 'key'
          : null;
  const keyNeeded = status?.state === 'needs-key';
  const savedUrl =
    status?.connection && status.connection.kind !== 'local'
      ? status.connection.url
      : '';
  const form = useConnectForm(
    purpose,
    purpose === 'key' ? savedUrl : '',
    purpose === 'key' && !keyNeeded
      ? (): void => setChangingKey(false)
      : undefined,
  );

  return (
    <ProviderDialog
      title={ACCOUNT_PROXY_SETTINGS_TITLE}
      subtitle={ACCOUNT_PROXY_PAGE_DESCRIPTION}
      dataTestId={dataTestId}
      onClose={onClose}
      footer={form?.actions}
      busy={form?.connecting ?? false}
    >
      {/* The flag served off hides the sections at once, before main has
          reconciled the proxy's status. */}
      {shown ? (
        <AccountProxySections
          status={status}
          mode={mode}
          onModeChange={setMode}
          form={form}
          connected={connected}
          onChangeKey={(): void => setChangingKey(true)}
        />
      ) : null}
    </ProviderDialog>
  );
}

function AccountProxySections({
  status,
  mode,
  onModeChange,
  form,
  connected,
  onChangeKey,
}: {
  readonly status: AccountProxyStatus;
  readonly mode: AccountProxyMode;
  readonly onModeChange: (next: AccountProxyMode) => void;
  readonly form: ConnectForm | null;
  readonly connected: boolean;
  readonly onChangeKey: () => void;
}): JSX.Element {
  const local = status.connection?.kind === 'local';
  if (!status.available) {
    return (
      <>
        <TermsNotice searchTarget />
        {status.connection ? (
          <TurnedOnSection status={status} />
        ) : (
          <TurnOnSection />
        )}
      </>
    );
  }

  return (
    <>
      {status.state === 'not-configured' ? (
        <SettingsSection
          dataTestId="settings-account-proxy-section"
          footer={form?.failure}
        >
          <SettingsGroup
            dataTestId={form ? 'account-proxy-connect-form' : undefined}
          >
            {status.local.phase === 'unsupported' ? null : (
              <AccountProxyModeRow mode={mode} onChange={onModeChange} />
            )}
            {form ? (
              form.fields
            ) : (
              <AccountProxyLocalSetup local={status.local} />
            )}
          </SettingsGroup>
        </SettingsSection>
      ) : (
        <ConnectionSection
          status={status}
          form={form}
          onChangeKey={onChangeKey}
        />
      )}
      <TermsNotice />
      <TurnedOnSection status={status} />
      {connected ? (
        <SettingsSection
          title="Proxy accounts"
          description="Accounts the proxy shares. Limits refresh every minute."
          dataTestId="account-proxy-accounts"
        >
          <SettingsGroup>
            {status.accounts.length > 0 ? (
              <AccountProxyAccountList
                accounts={status.accounts}
                variant="row"
                actionsDisabled={
                  status.error?.code === 'unauthorized' ||
                  status.error?.code === 'blocked'
                }
              />
            ) : local ? null : (
              <SettingsRow
                label="No accounts yet"
                description="Sign accounts in on the server. They appear here within a minute."
              />
            )}
            {local ? <AccountProxyAddAccount status={status} /> : null}
          </SettingsGroup>
        </SettingsSection>
      ) : null}
      {connected ? <RoutingSection status={status} /> : null}
    </>
  );
}
