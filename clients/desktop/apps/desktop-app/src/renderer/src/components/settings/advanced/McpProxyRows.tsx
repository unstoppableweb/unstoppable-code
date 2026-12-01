import { type JSX, useEffect, useState } from 'react';
import { toAppError } from '@canopy/protocol/app-errors';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import {
  DEFAULT_MCP_PROXY_PORT,
  type McpHttpAuthHandler,
} from '@canopy/desktop-shared/types';
import type {
  McpProxyState,
  McpProxyStatus,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  Button,
  FieldError,
  SettingsSelect,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  MCP_HTTP_AUTH_CANOPY_DESCRIPTION,
  MCP_HTTP_AUTH_CANOPY_LABEL,
  MCP_HTTP_AUTH_PROVIDER_DESCRIPTION,
  MCP_HTTP_AUTH_PROVIDER_LABEL,
  MCP_PORT_VALIDATION_ERROR,
  MCP_SAVE_ERROR_FALLBACK,
  MCP_SAVED_TEXT,
  mcpProxyErrorBanner,
  parseMcpProxyPort,
} from '../mcp-tab-helpers';
import {
  SettingsDescriptionLoading,
  SettingsRow,
  SettingsTextField,
} from '../SettingsLayout';

const AUTH_OPTIONS: readonly SettingsSelectOption<McpHttpAuthHandler>[] = [
  {
    value: 'canopy',
    label: MCP_HTTP_AUTH_CANOPY_LABEL,
    testId: 'settings-mcp-auth-canopy',
  },
  {
    value: 'provider',
    label: MCP_HTTP_AUTH_PROVIDER_LABEL,
    testId: 'settings-mcp-auth-provider',
  },
];

/** Offered only while account connections are on. */
const ACCOUNT_AUTH_OPTION: SettingsSelectOption<McpHttpAuthHandler> = {
  value: 'account',
  label: 'Account (via cloud)',
  testId: 'settings-mcp-auth-account',
};

function authDescription(handler: McpHttpAuthHandler): string {
  switch (handler) {
    case 'account':
      return 'Uses your connected cloud account through the local proxy.';
    case 'canopy':
      return MCP_HTTP_AUTH_CANOPY_DESCRIPTION;
    case 'provider':
      return MCP_HTTP_AUTH_PROVIDER_DESCRIPTION;
  }
}

function statusLabel(status: McpProxyStatus): string {
  switch (status) {
    case 'stopped':
      return 'Stopped';
    case 'running':
      return 'Running';
    case 'error':
      return 'Error';
  }
}

/** The local MCP proxy's state, kept current by main's broadcasts. */
function useMcpProxyState(): McpProxyState | null {
  const [state, setState] = useState<McpProxyState | null>(null);
  useEffect(() => {
    let cancelled = false;
    void window.mcpServers
      .getProxyState()
      .then((next: McpProxyState): void => {
        if (!cancelled) setState(next);
      })
      .catch((error: unknown): void => {
        // Non-fatal: the rows keep their loading or saved values.
        reportClientAppError(error);
      });
    const unsubscribe = window.mcpServers.onProxyStatus(
      (next: McpProxyState): void => {
        setState(next);
      },
    );
    return (): void => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
  return state;
}

interface McpProxySettingsRowsProps {
  /** The saved default auth path. */
  readonly authHandler: McpHttpAuthHandler;
  /** The saved proxy port. */
  readonly port: number;
  readonly onAuthHandlerChange: (handler: McpHttpAuthHandler) => void;
}

/**
 * Settings › Advanced › MCP servers: the default auth path for HTTP MCP
 * servers and the local proxy's port. They wait here until Customize's MCP
 * servers page has a place for them. The auth path saves at once; a port
 * change restarts the proxy, so it applies only on Apply.
 */
export function McpProxySettingsRows({
  authHandler,
  port,
  onAuthHandlerChange,
}: McpProxySettingsRowsProps): JSX.Element {
  const accountConnectionsEnabled = useFeatureFlagsStore((state): boolean =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopySharedMcpAccountConnections.key),
  );
  const proxyState = useMcpProxyState();
  const portLocked = proxyState?.portLocked === true;
  const [portInput, setPortInput] = useState(String(port));
  const [appliedPort, setAppliedPort] = useState(port);
  const [saving, setSaving] = useState(false);
  const [applyError, setApplyError] = useState<InlineFailure | null>(null);
  const [portError, setPortError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    setPortInput(String(port));
    setAppliedPort(port);
  }, [port]);

  useEffect(() => {
    if (proxyState?.portLocked && Number.isFinite(proxyState.port)) {
      setPortInput(String(proxyState.port));
    }
  }, [proxyState]);

  async function applyPort(next: number): Promise<void> {
    setSaved(false);
    setApplyError(null);
    setPortError(null);
    setSaving(true);
    try {
      await window.mcpServers.applyProxyPort(next);
      setAppliedPort(next);
      setSaved(true);
    } catch (error: unknown) {
      const appError = toAppError(resolveClientAppError(error));
      if (appError)
        setApplyError(inlineFailure(appError, MCP_SAVE_ERROR_FALLBACK));
    } finally {
      setSaving(false);
    }
  }

  function handleApply(): void {
    const parsed = parseMcpProxyPort(portInput);
    if (parsed === null) {
      setSaved(false);
      setApplyError(null);
      setPortError(MCP_PORT_VALIDATION_ERROR);
      return;
    }
    void applyPort(parsed);
  }

  function handleReset(): void {
    setPortInput(String(DEFAULT_MCP_PROXY_PORT));
    void applyPort(DEFAULT_MCP_PROXY_PORT);
  }

  const authOptions = accountConnectionsEnabled
    ? [...AUTH_OPTIONS, ACCOUNT_AUTH_OPTION]
    : AUTH_OPTIONS;
  const inputPort = parseMcpProxyPort(portInput);
  const showReset =
    !portLocked &&
    (appliedPort !== DEFAULT_MCP_PROXY_PORT ||
      inputPort !== DEFAULT_MCP_PROXY_PORT);
  const { error: proxyError, details: proxyErrorDetails } = mcpProxyErrorBanner(
    applyError,
    proxyState,
  );

  return (
    <>
      <SettingsRow
        label="Default auth path"
        htmlFor="settings-mcp-auth-handler"
        description={
          <span data-testid="settings-mcp-auth-description">
            {authDescription(authHandler)}
          </span>
        }
        control={
          <SettingsSelect
            id="settings-mcp-auth-handler"
            width="fit"
            options={authOptions}
            value={authHandler}
            onValueChange={onAuthHandlerChange}
            data-testid="settings-mcp-auth-pill"
          />
        }
      />
      <SettingsRow
        label="Proxy port"
        htmlFor="settings-mcp-port-input"
        description={
          portLocked ? (
            <span data-testid="settings-mcp-port-locked">
              The proxy port has been locked by app setup.
            </span>
          ) : (
            `Used for HTTP MCP servers when the auth path is ${MCP_HTTP_AUTH_CANOPY_LABEL}. It only listens on 127.0.0.1.`
          )
        }
        control={
          <>
            <SettingsTextField
              id="settings-mcp-port-input"
              type="number"
              width="compact"
              min={1}
              max={65535}
              value={portInput}
              disabled={portLocked}
              onChange={(event): void => {
                setPortInput(event.target.value);
                setSaved(false);
                setApplyError(null);
                setPortError(null);
              }}
              aria-invalid={portError !== null ? true : undefined}
              aria-describedby={
                portError !== null ? 'settings-mcp-port-error' : undefined
              }
              data-testid="settings-mcp-port-input"
            />
            {showReset && (
              <Button
                size="compact"
                variant="secondary"
                onClick={handleReset}
                disabled={saving}
                data-testid="settings-mcp-reset"
              >
                Reset
              </Button>
            )}
            <Button
              size="compact"
              variant="secondary"
              onClick={handleApply}
              disabled={portLocked}
              loading={saving}
              loadingLabel="Applying…"
              data-testid="settings-mcp-save"
            >
              Apply
            </Button>
          </>
        }
      >
        {saved && (
          <p className="text-xs fg-success" data-testid="settings-mcp-saved">
            {MCP_SAVED_TEXT}
          </p>
        )}
        {portError !== null && (
          <FieldError
            id="settings-mcp-port-error"
            announce
            data-testid="settings-mcp-port-error"
          >
            {portError}
          </FieldError>
        )}
        <DesktopErrorBanner
          errorSource="settings-mcp-error"
          className=""
          error={proxyError}
          testId="settings-mcp-error"
          {...(proxyErrorDetails ? { details: proxyErrorDetails } : {})}
        />
      </SettingsRow>
    </>
  );
}

/**
 * Settings › Advanced › Diagnostics › MCP proxy: whether the local MCP proxy
 * runs, said in the row's subtitle, with when it last changed.
 */
export function McpProxyStatusRow(): JSX.Element {
  const proxyState = useMcpProxyState();
  const refreshed =
    proxyState?.refreshedAt === undefined
      ? ''
      : ` Last changed ${new Date(proxyState.refreshedAt).toLocaleTimeString()}.`;
  return (
    <SettingsRow
      label="MCP proxy"
      dataTestId="settings-mcp-proxy-status"
      description={
        proxyState === null ? (
          <SettingsDescriptionLoading dataTestId="settings-mcp-proxy-status-loading" />
        ) : (
          `${statusLabel(proxyState.status)} on port ${proxyState.port}.${refreshed}`
        )
      }
    />
  );
}
