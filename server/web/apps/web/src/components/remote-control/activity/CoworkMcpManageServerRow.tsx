'use client';

import { useId, useRef, useState, type JSX } from 'react';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  Button,
  MENU_GAP,
  Menu,
  McpManageRowSurface,
  McpSignInPendingActions,
  McpSignInPendingStatus,
  Badge,
  ToggleSwitch,
  type ActionMenuItem,
  StatusLabel,
} from '@canopy/ui-shared/components';
import { MoreHorizontalIcon } from '@canopy/ui-shared/icons';
import {
  LogoutIcon,
  McpServerIcon,
  PersonIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { mcpConnectErrorCodeTitle } from '@canopy/ui-shared/lib';
import type { McpConnectFailure } from '../chat/AccountMcpConnection';
import {
  coworkMcpRowLabel,
  type CoworkMcpManageRow,
} from './cowork-mcp-manage-rows';

export type CoworkMcpManageMenuAction =
  | 'switch_account'
  | 'change_endpoint'
  | 'sign_out';

export interface CoworkMcpManageServerRowProps {
  readonly row: CoworkMcpManageRow;
  readonly error: McpConnectFailure | null;
  readonly onToggle: (row: CoworkMcpManageRow, on: boolean) => void;
  readonly onReconnect: (row: CoworkMcpManageRow) => void;
  readonly onCancelSignIn: (row: CoworkMcpManageRow) => void;
  readonly onMenuAction: (
    row: CoworkMcpManageRow,
    action: CoworkMcpManageMenuAction,
  ) => void;
}

function statusClassName(row: CoworkMcpManageRow): string {
  if (row.signIn === 'signed_in') return row.on ? 'fg-success-strong' : '';
  return row.signIn === 'not_needed' ? 'fg-tertiary' : '';
}

/**
 * One server in the MCP servers dialog: its name, description and sign-in
 * line, an on/off switch, and the action or menu its sign-in calls for.
 */
export function CoworkMcpManageServerRow({
  row,
  error,
  onToggle,
  onReconnect,
  onCancelSignIn,
  onMenuAction,
}: CoworkMcpManageServerRowProps): JSX.Element {
  const { item } = row;
  const signInUrl = item.signInUrl;
  const busy =
    item.connecting === true ||
    item.disconnecting === true ||
    item.toggling === true ||
    signInUrl !== undefined;
  return (
    <McpManageRowSurface group={row.group} enabled={row.on}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`truncate text-s font-medium ${row.on ? 'fg-primary' : 'fg-secondary'}`}
            data-testid="mcp-manage-row-name"
          >
            {item.displayName}
          </span>
          {row.showConfigName && (
            <span className="shrink-0 text-2xs fg-tertiary">
              {item.configName}
            </span>
          )}
          {signInUrl !== undefined ? (
            <McpSignInPendingStatus
              variant="pill"
              dataTestId="mcp-manage-row-pill"
            />
          ) : (
            row.pill !== null && (
              <Badge tone="warning" data-testid="mcp-manage-row-pill">
                {row.pill}
              </Badge>
            )
          )}
        </div>
        <RowDetail row={row} />
        {error !== null && (
          <p
            role="status"
            title={mcpConnectErrorCodeTitle(error.code)}
            className="mt-0.5 text-2xs"
            data-mcp-error-code={error.code ?? undefined}
            data-testid="mcp-manage-row-error"
          >
            <StatusLabel>{error.message}</StatusLabel>
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <RowSignInAction
          row={row}
          busy={busy}
          onReconnect={onReconnect}
          onCancelSignIn={onCancelSignIn}
        />
        <ToggleSwitch
          checked={row.on}
          disabled={busy}
          label={coworkMcpRowLabel(row)}
          onChange={(next): void => onToggle(row, next)}
          dataTestId="mcp-manage-row-switch"
        />
        {row.hasMenu ? (
          <CoworkMcpServerMenu
            name={coworkMcpRowLabel(row)}
            canChangeEndpoint={row.canChangeEndpoint}
            disabled={busy}
            testIdPrefix="mcp-manage-row"
            onAction={(action): void => onMenuAction(row, action)}
          />
        ) : (
          <span className="w-6 shrink-0" aria-hidden="true" />
        )}
      </div>
    </McpManageRowSurface>
  );
}

function RowDetail({
  row,
}: {
  readonly row: CoworkMcpManageRow;
}): JSX.Element | null {
  const description = row.item.description.trim();
  if (description === '' && row.status === null) return null;
  // The description gives way first: the sign-in status never truncates.
  return (
    <p
      className="flex min-w-0 items-baseline text-2xs fg-secondary"
      data-testid="mcp-manage-row-detail"
    >
      {description !== '' && (
        <span
          className="min-w-0 truncate"
          data-testid="mcp-manage-row-description"
        >
          {description}
        </span>
      )}
      {description !== '' && row.status !== null && (
        <span aria-hidden="true" className="shrink-0 px-1 fg-tertiary">
          ·
        </span>
      )}
      {row.status !== null && (
        <span
          className={`shrink-0 whitespace-nowrap ${statusClassName(row)}`}
          data-testid="mcp-manage-row-status"
        >
          {row.status}
        </span>
      )}
    </p>
  );
}

interface RowSignInActionProps {
  readonly row: CoworkMcpManageRow;
  readonly busy: boolean;
  readonly onReconnect: CoworkMcpManageServerRowProps['onReconnect'];
  readonly onCancelSignIn: CoworkMcpManageServerRowProps['onCancelSignIn'];
}

/** A waiting sign-in's Reopen and cancel, or Reconnect for an expired one. */
function RowSignInAction({
  row,
  busy,
  onReconnect,
  onCancelSignIn,
}: RowSignInActionProps): JSX.Element | null {
  const { signInUrl, connecting } = row.item;
  if (signInUrl !== undefined)
    return (
      <McpSignInPendingActions
        variant="compact"
        authorizationUrl={signInUrl}
        onCancel={(): void => onCancelSignIn(row)}
        dataTestId="mcp-manage-row-sign-in"
      />
    );
  if (row.group !== 'attention') return null;
  return (
    <Button
      variant="primary"
      size="compact"
      disabled={busy}
      onClick={(): void => onReconnect(row)}
      data-testid="mcp-manage-row-reconnect"
    >
      {connecting === true ? 'Opening sign-in…' : 'Reconnect'}
    </Button>
  );
}

export interface CoworkMcpServerMenuProps {
  readonly name: string;
  readonly canChangeEndpoint: boolean;
  readonly disabled: boolean;
  /** Prefixes `-menu-trigger`, `-menu`, `-switch-account`, `-change-endpoint` and `-sign-out`. */
  readonly testIdPrefix: string;
  readonly onAction: (action: CoworkMcpManageMenuAction) => void;
}

/**
 * A signed-in server's ⋯ menu, shared by the MCP servers dialog and the MCP
 * Servers card: Switch account, Change endpoint for a server with several,
 * and Sign out apart from them.
 */
export function CoworkMcpServerMenu({
  name,
  canChangeEndpoint,
  disabled,
  testIdPrefix,
  onAction,
}: CoworkMcpServerMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  // Switch account and Change endpoint, then Sign out in its own last group.
  const items: ActionMenuItem<CoworkMcpManageMenuAction>[] = [
    {
      key: 'switch_account',
      label: 'Switch account',
      icon: <PersonIcon />,
      testId: `${testIdPrefix}-switch-account`,
    },
  ];
  if (canChangeEndpoint) {
    items.push({
      key: 'change_endpoint',
      label: 'Change endpoint',
      icon: <McpServerIcon />,
      testId: `${testIdPrefix}-change-endpoint`,
    });
  }
  items.push({
    key: 'sign_out',
    label: 'Sign out',
    icon: <LogoutIcon />,
    tone: 'destructive',
    separatorBefore: true,
    testId: `${testIdPrefix}-sign-out`,
  });
  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={`More actions for ${name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={(): void => setOpen((value) => !value)}
        data-testid={`${testIdPrefix}-menu-trigger`}
      >
        <MoreHorizontalIcon size="sm" aria-hidden="true" />
      </Button>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-right"
        gap={MENU_GAP}
        interaction="menu"
        aria-label={`Actions for ${name}`}
        data-testid={`${testIdPrefix}-menu`}
        className="w-48"
      >
        <ActionMenuRowStyle>
          <ActionMenuItems
            items={items}
            onSelect={(item): void => {
              setOpen(false);
              // Hand focus back to the trigger, as a Menu pick does.
              triggerRef.current?.focus({ preventScroll: true });
              onAction(item.key);
            }}
          />
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}
