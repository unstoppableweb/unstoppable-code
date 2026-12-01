'use client';

import { useMemo, type JSX } from 'react';
import type { McpServersSectionItem } from '@canopy/ui-app';
import {
  ActivityActionCardButton,
  HeaderActionButton,
  McpSignInPendingActions,
  McpSignInPendingStatus,
  Notice,
  Badge,
} from '@canopy/ui-shared';
import {
  Button,
  FormField,
  McpServerCardRow,
  McpRowSettings,
  TextInput,
  type McpRowDestination,
  StatusLabel,
  Surface,
} from '@canopy/ui-shared/components';
import {
  accountMcpSettingsPath,
  cloudPluginDetailPath,
} from '../plugins/plugin-browse-paths';
import { McpServerIcon, SettingsIcon } from '@canopy/ui-shared/icons';
import {
  mcpConnectErrorCodeTitle,
  mcpSignInStatusLabel,
} from '@canopy/ui-shared/lib';
import {
  AccountMcpClientFields,
  McpConnectFailureText,
  type McpConnectFailure,
} from '../chat/AccountMcpConnection';
import {
  coworkMcpCardView,
  coworkMcpManageRow,
  coworkMcpRowLabel,
  type CoworkMcpManageRow,
} from './cowork-mcp-manage-rows';
import { CoworkMcpServerMenu } from './CoworkMcpManageServerRow';
import {
  COWORK_MCP_MANAGE_LABEL,
  COWORK_MCP_SERVERS_EMPTY_LABEL,
  type CoworkMcpServerItem,
  type CoworkMcpServersModel,
} from './use-cowork-mcp-servers';
import {
  useCoworkMcpSignInSteps,
  type CoworkMcpSignInSteps,
} from './use-cowork-mcp-sign-in-steps';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';

export type RowExtraRenderer = (
  server: McpServersSectionItem,
) => JSX.Element | null;

/**
 * Host-owned content under a New Task sign-in strip row: the access-token or
 * OAuth app prompt and the row's latest failure. A pending sign-in stays on
 * the row itself ({@link McpServersSectionItem.signInUrl}), and the endpoint
 * is chosen in the sign-in step that Sign in opens.
 */
export function coworkMcpRowExtraRenderer(
  model: CoworkMcpServersModel,
): RowExtraRenderer {
  return function renderCoworkMcpRowExtra(
    server: McpServersSectionItem,
  ): JSX.Element | null {
    const row = model.rowState(server);
    const disconnectError = model.rowError(server);
    if (row === undefined) return null;
    // The disconnect is the latest thing the user did to the row, so its
    // failure outranks whatever an earlier connect attempt left behind.
    const error: McpConnectFailure | null =
      disconnectError ??
      (row.error === null ? null : { message: row.error, code: row.errorCode });
    if (!row.needsToken && row.clientSetup === null && error === null)
      return null;
    return (
      <div
        className="pt-1.5 flex flex-col gap-1"
        data-testid="mcp-servers-card-row-extra"
      >
        <AccountMcpClientFields
          serverName={server.displayName}
          row={row}
          onChange={(draft): void => model.setOAuthClient(server.key, draft)}
          compact
        />
        {row.needsToken && (
          <FormField label="Access token">
            {(control) => (
              <TextInput
                {...control}
                density="compact"
                type="password"
                autoComplete="off"
                value={row.bearerToken}
                onChange={(event): void =>
                  model.setBearerToken(server.key, event.target.value)
                }
              />
            )}
          </FormField>
        )}
        {error !== null && (
          <p
            role="status"
            title={mcpConnectErrorCodeTitle(error.code)}
            className="text-2xs"
            data-mcp-error-code={error.code ?? undefined}
          >
            <StatusLabel>{error.message}</StatusLabel>
          </p>
        )}
      </div>
    );
  };
}

export interface CoworkMcpServerListProps {
  readonly model: CoworkMcpServersModel;
  readonly servers: readonly CoworkMcpServerItem[];
  /** A callback failure that matched none of {@link servers}, shown above them. */
  readonly callbackError: McpConnectFailure | null;
  readonly emptyLabel: string;
}

/** The latest failure on a row: its own action first, then its last start. */
function cardRowError(
  model: CoworkMcpServersModel,
  item: CoworkMcpServerItem,
): McpConnectFailure | null {
  const actionError = model.rowError(item);
  if (actionError !== null) return actionError;
  const row = model.rowState(item);
  return row === undefined || row.error === null
    ? null
    : { message: row.error, code: row.errorCode };
}

/**
 * The MCP Servers card's rows, in the dialog's vocabulary: the description
 * (or the plugin that brought the server), a status only when the server
 * needs the user, and the dialog's ⋯ menu for a signed-in server.
 */
export function CoworkMcpServerList({
  model,
  servers,
  callbackError,
  emptyLabel,
}: CoworkMcpServerListProps): JSX.Element {
  const steps = useCoworkMcpSignInSteps(model);
  const rows = useMemo(() => {
    const configsPerServer = new Map<string, number>();
    for (const item of model.servers)
      configsPerServer.set(
        item.target.serverKey,
        (configsPerServer.get(item.target.serverKey) ?? 0) + 1,
      );
    return servers.map((item) =>
      coworkMcpManageRow(
        item,
        (configsPerServer.get(item.target.serverKey) ?? 0) > 1,
      ),
    );
  }, [model.servers, servers]);
  return (
    <>
      {callbackError !== null && (
        <div className="pb-2">
          <Notice
            errorSource="mcp-servers-card-callback-error-cowork-section"
            intent="destructive"
            role="status"
            data-testid="mcp-servers-card-callback-error"
          >
            <McpConnectFailureText failure={callbackError} />
          </Notice>
        </div>
      )}
      {model.loading && rows.length === 0 ? (
        <p
          className="text-xs fg-secondary"
          data-testid="mcp-servers-card-loading"
        >
          Checking MCP servers…
        </p>
      ) : model.error !== null ? (
        <ErrorBanner
          errorSource="mcp-servers-card-error-model"
          className=""
          error={model.error}
          testId="mcp-servers-card-error"
        />
      ) : rows.length === 0 ? (
        <p
          className="text-xs fg-secondary"
          data-testid="mcp-servers-card-empty"
        >
          {emptyLabel}
        </p>
      ) : (
        <Surface variant="group" size="small" className="overflow-hidden">
          <ul className="divide-y" data-testid="mcp-servers-card-list">
            {rows.map(
              (row): JSX.Element => (
                <CoworkMcpServerCardRow
                  key={row.item.key}
                  row={row}
                  model={model}
                  steps={steps}
                />
              ),
            )}
          </ul>
        </Surface>
      )}
      {steps.element}
    </>
  );
}

export function coworkMcpRowNavigation(
  item: CoworkMcpServerItem,
  settings = false,
): McpRowDestination | undefined {
  if (!item.target.serverKey || !item.target.configId) return undefined;
  const via = item.via;
  return {
    kind: 'link',
    href:
      !settings && via?.kind === 'plugin'
        ? cloudPluginDetailPath(via.marketplaceId, via.pluginName)
        : accountMcpSettingsPath(item.target.serverKey, item.target.configId),
  };
}

interface CoworkMcpServerCardRowProps {
  readonly row: CoworkMcpManageRow;
  readonly model: CoworkMcpServersModel;
  readonly steps: CoworkMcpSignInSteps;
}

function CoworkMcpServerCardRow({
  row,
  model,
  steps,
}: CoworkMcpServerCardRowProps): JSX.Element {
  const { item } = row;
  const view = coworkMcpCardView(row);
  const signInUrl = item.signInUrl;
  const actionLabel =
    row.auth === 'required' &&
    (row.signIn === 'expired' || row.signIn === 'signed_out')
      ? 'Sign in'
      : view.action?.label;
  const busy =
    item.connecting === true ||
    item.disconnecting === true ||
    item.toggling === true ||
    signInUrl !== undefined;
  const subtitle =
    item.viaPluginName === undefined
      ? item.description.trim()
      : `From the ${item.viaPluginName} plugin`;
  const error = cardRowError(model, item);
  return (
    <McpServerCardRow
      name={item.displayName}
      destination={coworkMcpRowNavigation(item)}
      enabled={item.enabled}
      alignActions="center"
      status={
        <>
          {row.showConfigName && (
            <span className="shrink-0 text-2xs fg-tertiary">
              {item.configName}
            </span>
          )}
          {signInUrl !== undefined ? (
            <McpSignInPendingStatus
              serviceName={item.displayName}
              variant="pill"
              dataTestId="mcp-servers-card-badge"
            />
          ) : (
            view.badge !== null && (
              <Badge
                tone={view.badge.tone === 'attention' ? 'warning' : 'neutral'}
                data-testid="mcp-servers-card-badge"
              >
                {row.auth === 'required'
                  ? mcpSignInStatusLabel(item)
                  : view.badge.label}
              </Badge>
            )
          )}
        </>
      }
      actions={
        <>
          {signInUrl !== undefined ? (
            <McpSignInPendingActions
              serviceName={item.displayName}
              variant="compact"
              authorizationUrl={signInUrl}
              onCancel={(): void => model.cancelAuthorization(item.key)}
              dataTestId="mcp-servers-card-sign-in"
            />
          ) : (
            view.action !== null && (
              <Button
                type="button"
                variant="primary"
                size="compact"
                disabled={busy}
                aria-label={
                  actionLabel === 'Sign in'
                    ? `Sign in to ${item.displayName}`
                    : undefined
                }
                onClick={(): void => {
                  if (view.action !== null) steps.begin(item, view.action.mode);
                }}
                data-testid="mcp-servers-card-connect"
              >
                {item.connecting === true ? 'Opening sign-in…' : actionLabel}
              </Button>
            )
          )}
          {row.hasMenu && (
            <CoworkMcpServerMenu
              name={coworkMcpRowLabel(row)}
              canChangeEndpoint={row.canChangeEndpoint}
              disabled={busy}
              testIdPrefix="mcp-servers-card"
              onAction={(action): void => {
                if (action === 'sign_out') model.disconnect(item);
                else steps.open(item, action);
              }}
            />
          )}
        </>
      }
    >
      <McpRowSettings
        name={item.displayName}
        destination={coworkMcpRowNavigation(item, true)}
      />
      {subtitle !== '' && (
        <p
          className="truncate text-2xs fg-secondary"
          data-testid="mcp-servers-card-subtitle"
        >
          {subtitle}
        </p>
      )}
      {error !== null && (
        <p
          role="status"
          title={mcpConnectErrorCodeTitle(error.code)}
          className="mt-0.5 text-2xs"
          data-mcp-error-code={error.code ?? undefined}
        >
          <StatusLabel>{error.message}</StatusLabel>
        </p>
      )}
    </McpServerCardRow>
  );
}

/** Whether the card has anything to list or report for the active chat. */
export function coworkMcpServersCardHasContent(
  model: Pick<
    CoworkMcpServersModel,
    'chatServers' | 'loading' | 'error' | 'chatCallbackError'
  >,
): boolean {
  return (
    model.chatServers.length > 0 ||
    model.loading ||
    model.error !== null ||
    model.chatCallbackError !== null
  );
}

export interface CoworkMcpServersEmptyCardProps {
  readonly onManage: () => void;
}

/**
 * The card when the active chat uses no MCP server: one full-card action
 * that opens Manage MCP servers, as desktop's empty card opens its picker.
 */
export function CoworkMcpServersEmptyCard({
  onManage,
}: CoworkMcpServersEmptyCardProps): JSX.Element {
  return (
    <ActivityActionCardButton
      icon={<McpServerIcon size="sm" />}
      label={COWORK_MCP_MANAGE_LABEL}
      description={COWORK_MCP_SERVERS_EMPTY_LABEL}
      onClick={onManage}
      data-testid="mcp-servers-card-manage-empty"
    />
  );
}

export interface CoworkMcpServersManageButtonProps {
  readonly onManage: () => void;
}

/** The card header's Manage MCP servers action. */
export function CoworkMcpServersManageButton({
  onManage,
}: CoworkMcpServersManageButtonProps): JSX.Element {
  return (
    <HeaderActionButton
      iconOnly
      tone="neutral"
      aria-label={COWORK_MCP_MANAGE_LABEL}
      data-testid="mcp-servers-card-manage"
      onClick={(event): void => {
        // The header row toggles the section; the action must not.
        event.stopPropagation();
        onManage();
      }}
    >
      <SettingsIcon />
    </HeaderActionButton>
  );
}

export interface CoworkMcpServersSectionProps {
  readonly model: CoworkMcpServersModel;
  /**
   * Render the Manage MCP servers action inside the body. Only the grid's
   * activity card needs it: it renders the body without the header that
   * carries the action on the rail.
   */
  readonly onManage?: () => void;
}

/**
 * The cowork MCP Servers card body: the servers the active chat selected,
 * each with its status and Connect, Reconnect or Disconnect. Every other
 * account server lives in Manage MCP servers.
 */
export function CoworkMcpServersSection({
  model,
  onManage,
}: CoworkMcpServersSectionProps): JSX.Element {
  if (
    onManage !== undefined &&
    model.servers.length > 0 &&
    !coworkMcpServersCardHasContent(model)
  )
    return <CoworkMcpServersEmptyCard onManage={onManage} />;
  return (
    <>
      {onManage !== undefined && model.servers.length > 0 && (
        <div className="pb-2 flex justify-end">
          <HeaderActionButton
            data-testid="mcp-servers-card-manage"
            onClick={onManage}
          >
            {COWORK_MCP_MANAGE_LABEL}
          </HeaderActionButton>
        </div>
      )}
      <CoworkMcpServerList
        model={model}
        servers={model.chatServers}
        callbackError={model.chatCallbackError}
        emptyLabel={COWORK_MCP_SERVERS_EMPTY_LABEL}
      />
    </>
  );
}
