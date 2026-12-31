'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { PlusIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  ACCOUNT_MCP_LABEL_MAX_LENGTH,
  accountMcpDefaultConnection,
  isAccountMcpAuthorizationPending,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';
import {
  AccountRowDetails,
  Badge,
  Dot,
  Inline,
  Stack,
  Button,
  ConfirmDialog,
  CustomizeRowMenu,
  DisclosureChevron,
  DisclosureToggle,
  ErrorBanner,
  Notice,
  NoticeButton,
  RenameDialog,
  ComponentSection,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  type AccountRowSlots,
  type CustomizeRowMenuItem,
  type DotTone,
} from '@canopy/ui-shared/components';
import { accountMcpAccountName } from './accountMcpRows';
import {
  mcpConnectActionButtonLabel,
  type McpConnectAction,
} from './McpConnectActionButton';
import { McpSignInPlacementPicker } from './McpSignInPlacementPicker';
import type { McpSignInPlacementChoice as PlacementChoice } from './mcp-sign-in-placement';

export interface McpAccountActionsPort {
  readonly addAccount?: (
    label: string,
    placement?: PlacementChoice,
  ) => Promise<string | null>;
  readonly beginAddAccount?: () => void;
  readonly signInAccount?: (
    connection: AccountMcpConnection,
  ) => Promise<string | null>;
  readonly renameAccount: (
    connectionId: string,
    label: string | null,
  ) => Promise<string | null>;
  readonly makeDefault: (connectionId: string) => Promise<string | null>;
  readonly removeAccount: (connectionId: string) => Promise<string | null>;
  readonly removeFailureRecorded?: () => boolean;
}

export type McpAccountSelection =
  | { readonly kind: 'account'; readonly id: string }
  | { readonly kind: 'device' };

export type McpAccountDeviceEffect = 'replaced' | 'skipped';

export type McpAccountDeviceEffects = Readonly<
  Partial<Record<string, McpAccountDeviceEffect>>
>;

function deviceEffectNote(
  effect: McpAccountDeviceEffect | undefined,
  serverName: string,
): string | undefined {
  switch (effect) {
    case 'replaced':
      return `On this computer, chats that pick this account use the ${serverName} copy set up on this computer instead.`;
    case 'skipped':
      return `On this computer, chats that pick this account don’t get ${serverName}: the copy set up on this computer has no setup for it.`;
    case undefined:
      return undefined;
  }
}

type OpenDialog =
  | { kind: 'add' }
  | { kind: 'rename'; connectionId: string }
  | { kind: 'remove'; connectionId: string };

function accountStatusTone(connection: AccountMcpConnection): DotTone {
  if (connection.enabled === false) return 'filter';
  switch (connection.status) {
    case 'CONNECTED':
      return 'success';
    case 'REAUTH_REQUIRED':
    case 'PENDING':
      return 'attention';
    case 'DISCONNECTED':
      return 'filter';
  }
}

function accountStatus(connection: AccountMcpConnection): string {
  if (connection.enabled === false) return 'Turned off';
  switch (connection.status) {
    case 'CONNECTED':
      return 'Connected';
    case 'REAUTH_REQUIRED':
      return 'Needs reconnecting';
    case 'PENDING':
      return isAccountMcpAuthorizationPending(connection)
        ? 'Waiting for login'
        : 'Not connected';
    case 'DISCONNECTED':
      return 'Not connected';
  }
}

function accountSignInAction(
  connection: AccountMcpConnection,
): McpConnectAction | undefined {
  if (connection.enabled === false) return undefined;
  switch (connection.status) {
    case 'CONNECTED':
      return undefined;
    case 'REAUTH_REQUIRED':
      return 'reconnect';
    case 'PENDING':
    case 'DISCONNECTED':
      return 'connect';
  }
}

function listedAccountName(
  connection: AccountMcpConnection,
  serverName: string,
): string {
  if (!connection.label?.trim() && connection.configId === 'default')
    return serverName;
  return accountMcpAccountName(connection);
}

function placementHolderName(
  holderConnectionId: string | null,
  connections: readonly AccountMcpConnection[],
  serverName: string,
): string | null {
  if (holderConnectionId === null) return null;
  const holder = connections.find(
    (connection) => connection.id === holderConnectionId,
  );
  return holder ? listedAccountName(holder, serverName) : 'another account';
}

function McpAccountRow({
  dataTestId,
  name,
  badges,
  description,
  note,
  open,
  collapsible,
  disabled,
  menu,
  details,
  onOpen,
  contributeMenuItems,
  statusTone,
}: {
  dataTestId: string;
  name: string;
  badges: ReactNode;
  description: string;
  statusTone?: DotTone;
  note?: string;
  open: boolean;
  collapsible: boolean;
  disabled: boolean;
  menu?: (nameId: string) => ReactNode;
  details: ReactNode;
  onOpen: () => void;
  contributeMenuItems: AccountRowSlots['contributeMenuItems'];
}): JSX.Element {
  const bodyId = useId();
  const nameId = useId();
  const [projectsSlot, setProjectsSlot] = useState<HTMLElement | null>(null);
  const [statusSlot, setStatusSlot] = useState<HTMLElement | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const slots = useMemo(
    (): AccountRowSlots => ({
      projects: projectsSlot,
      status: statusSlot,
      setCheckFailed,
      actions: actionsSlot,
      contributeMenuItems,
    }),
    [actionsSlot, contributeMenuItems, projectsSlot, statusSlot],
  );
  const failed = open && checkFailed;
  const status = (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {statusTone ? (
        <Dot
          tone={failed ? 'danger' : statusTone}
          data-testid={`${dataTestId}-dot`}
        />
      ) : null}
      <span>
        {failed ? null : description}
        <span ref={setStatusSlot} className="contents" />
      </span>
    </span>
  );
  const title = (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
      <span id={nameId} className={REPLAY_BLOCK_CLASS}>
        {name}
      </span>
      {badges}
    </span>
  );
  const body = open && details ? details : null;
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [shown, setShown] = useState(false);
  const hasBody = body !== null;
  useEffect(() => {
    if (!hasBody) return undefined;
    const node = document.createElement('div');
    node.className = 'min-w-0';
    node.setAttribute('data-testid', `${dataTestId}-details`);
    setHost(node);
    const observer = new MutationObserver((): void =>
      setShown(showsSomething(node)),
    );
    observer.observe(node, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class'],
    });
    return (): void => {
      observer.disconnect();
      node.remove();
      setHost(null);
      setShown(false);
    };
  }, [hasBody, dataTestId]);
  const placeHost = (parent: HTMLElement | null): void => {
    if (parent && host && host.parentElement !== parent)
      parent.appendChild(host);
  };
  const portaled =
    body && host
      ? createPortal(
          menu ? (
            <AccountRowDetails slots={slots}>{body}</AccountRowDetails>
          ) : (
            body
          ),
          host,
        )
      : null;
  return (
    <>
      <DataTableRow verticalAlign="middle" data-testid={dataTestId}>
        <DataTableCell rowHeader tone="primary" overflow="wrap">
          <div className="py-1">
            <Stack gap="tight">
              <Inline gap="inline" wrap>
                {collapsible ? (
                  <DisclosureToggle
                    variant="row"
                    open={open}
                    bodyId={shown ? bodyId : undefined}
                    disabled={disabled && !open}
                    data-testid={`${dataTestId}-toggle`}
                    onClick={(): void => {
                      if (!open) onOpen();
                    }}
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <DisclosureChevron
                        direction={open ? 'down' : 'right'}
                        size="sm"
                      />
                      {title}
                    </span>
                  </DisclosureToggle>
                ) : (
                  title
                )}
                <span
                  ref={setProjectsSlot}
                  className="contents"
                  data-testid={`${dataTestId}-projects`}
                />
              </Inline>
              {note ? (
                <span
                  className="text-xs fg-secondary"
                  data-testid={`${dataTestId}-note`}
                >
                  {note}
                </span>
              ) : null}
            </Stack>
          </div>
          {shown ? null : <span ref={placeHost} className="sr-only" />}
        </DataTableCell>
        <DataTableCell align="right">
          <Inline gap="inline" justify="end">
            <span className="text-xs fg-secondary">{status}</span>
            <span ref={setActionsSlot} className="contents" />
            {menu?.(nameId)}
          </Inline>
        </DataTableCell>
      </DataTableRow>
      {shown ? (
        <DataTableRow verticalAlign="top">
          <DataTableCell colSpan={2} overflow="wrap">
            <div
              ref={placeHost}
              id={bodyId}
              role="region"
              aria-labelledby={nameId}
              className="min-w-0"
            />
          </DataTableCell>
        </DataTableRow>
      ) : null}
      {portaled}
    </>
  );
}

function showsSomething(node: HTMLElement): boolean {
  const copy = node.cloneNode(true);
  if (!(copy instanceof HTMLElement)) return false;
  for (const hidden of copy.querySelectorAll('.sr-only')) hidden.remove();
  return (
    (copy.textContent ?? '').trim() !== '' ||
    copy.querySelector('input, textarea, select, button, a[href]') !== null
  );
}

export function McpAccountControls({
  serverName,
  connections,
  selected,
  actions,
  onSelect,
  details,
  device = false,
  deviceEffects,
  deviceCopy = false,
  disabled = false,
  addPending = false,
  addBusy = false,
  addRecovery,
  connectionRecovery,
  addPlacement,
  placementNotice,
}: {
  serverName: string;
  connections: readonly AccountMcpConnection[];
  selected: McpAccountSelection | null;
  actions: McpAccountActionsPort | null | undefined;
  onSelect?: (selection: McpAccountSelection) => void;
  details: ReactNode;
  device?: boolean;
  deviceEffects?: McpAccountDeviceEffects;
  deviceCopy?: boolean;
  disabled?: boolean;
  addPending?: boolean;
  addBusy?: boolean;
  addRecovery?: {
    readonly refreshing: boolean;
    readonly unconfirmed?: true;
    readonly refresh: () => void;
    readonly stalePendingId?: string;
  };
  addPlacement?: {
    readonly scopeLabel: string;
    readonly holderConnectionId: string | null;
    readonly refresh?: () => void;
  } | null;
  placementNotice?: ReactNode;
  connectionRecovery?: {
    readonly refreshing: boolean;
    readonly refresh: () => void;
    readonly isPending: (configId: string) => boolean;
  };
}): JSX.Element | null {
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [addChoice, setAddChoice] = useState<PlacementChoice>('specific');
  const [rowItems, setRowItems] = useState<
    Readonly<Record<string, readonly CustomizeRowMenuItem[]>>
  >({});
  const contributeMenuItems = useCallback(
    (id: string, items: readonly CustomizeRowMenuItem[]): (() => void) => {
      setRowItems((previous) => ({ ...previous, [id]: items }));
      return (): void =>
        setRowItems((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(([key]) => key !== id),
          ),
        );
    },
    [],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorRecorded, setErrorRecorded] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const recovery = addRecovery ?? connectionRecovery;
  const recoveryNotice = recovery ? (
    <Notice
      role="status"
      actions={
        <NoticeButton
          aria-busy={recovery.refreshing}
          busyLabel="Refreshing…"
          disabled={recovery.refreshing}
          onClick={recovery.refresh}
        >
          Refresh accounts
        </NoticeButton>
      }
    >
      {addRecovery
        ? addRecovery.unconfirmed
          ? 'Refresh the account list to check whether the new account was saved.'
          : 'The new account was saved. Refresh the account list to check its login status.'
        : 'Login finished. Refresh the account list to check its status.'}
    </Notice>
  ) : null;
  const firstBesideDevice = connections.length === 0 && deviceCopy;
  if (connections.length === 0 && !(firstBesideDevice && actions))
    return recoveryNotice;
  const several = connections.length > 1;
  const addLabel = firstBesideDevice ? 'Add a cloud account' : 'Add account';
  const defaultAccount =
    accountMcpDefaultConnection(connections, connections[0]?.serverKey ?? '') ??
    connections[0];
  const ordered = [
    ...connections.filter((connection) => connection === defaultAccount),
    ...connections.filter((connection) => connection !== defaultAccount),
  ];
  const deviceSelected = device && selected?.kind === 'device';
  const selectedAccount = deviceSelected
    ? undefined
    : (connections.find(
        (connection) =>
          selected?.kind === 'account' && connection.id === selected.id,
      ) ?? defaultAccount);
  const collapsible = Boolean(onSelect) && (several || device);
  const run = async (
    work: () => Promise<string | null>,
    inDialog: boolean,
    recordedByHost?: () => boolean,
  ): Promise<void> => {
    setBusy(true);
    setRowError(null);
    try {
      const failure = await work();
      if (failure === null) {
        setDialog(null);
        setError(null);
      } else if (inDialog) {
        setErrorRecorded(recordedByHost?.() ?? false);
        setError(failure);
      } else setRowError(failure);
    } finally {
      setBusy(false);
    }
  };
  const locked = disabled || busy;
  const addAccount = actions?.addAccount;
  const signInAccount = actions?.signInAccount;
  const removing =
    dialog?.kind === 'remove'
      ? connections.find((connection) => connection.id === dialog.connectionId)
      : undefined;
  const menuItems = (
    connection: AccountMcpConnection,
    isDefault: boolean,
  ): CustomizeRowMenuItem[] =>
    actions
      ? [
          ...(isDefault
            ? []
            : [
                {
                  id: 'make-default',
                  label: 'Make default',
                  disabled: locked,
                  onSelect: (): void => {
                    void run(() => actions.makeDefault(connection.id), false);
                  },
                },
              ]),
          {
            id: 'rename',
            label: 'Rename',
            disabled: locked,
            onSelect: (): void => {
              setError(null);
              setDialog({ kind: 'rename', connectionId: connection.id });
            },
          },
          {
            id: 'remove',
            label: 'Remove…',
            destructive: true,
            disabled: locked,
            onSelect: (): void => {
              setError(null);
              setDialog({ kind: 'remove', connectionId: connection.id });
            },
          },
        ]
      : [];
  const headerNote = addPending
    ? signInAccount
      ? "Finish logging in to the new account in your browser. If the page didn't open, choose Log in on its row, or remove the account to cancel."
      : 'Finish logging in to the new account in your browser, or remove it to cancel.'
    : several
      ? 'New chats use the default account unless a project or chat picks another.'
      : firstBesideDevice
        ? `Only on this device. Add a cloud account so cloud chats and your other devices can use ${serverName} too.`
        : undefined;
  const controls = (
    <ComponentSection
      title="Accounts"
      testId="mcp-accounts-section"
      action={
        addAccount ? (
          <span className="text-s">
            <Button
              variant="link"
              disabled={locked || addPending || addBusy || Boolean(addRecovery)}
              data-testid="mcp-account-add"
              onClick={(): void => {
                setError(null);
                actions?.beginAddAccount?.();
                addPlacement?.refresh?.();
                setAddChoice(connections.length === 0 ? 'all' : 'specific');
                setDialog({ kind: 'add' });
              }}
            >
              <Inline as="span" gap="tight">
                <PlusIcon size="sm" aria-hidden />
                {addBusy ? 'Adding account…' : addLabel}
              </Inline>
            </Button>
          </span>
        ) : undefined
      }
    >
      {headerNote ? (
        <p
          className="text-pretty text-s fg-secondary"
          data-testid="mcp-accounts-header"
        >
          {headerNote}
        </p>
      ) : null}
      <ErrorBanner
        className=""
        error={rowError}
        errorSource="mcp-account-controls"
        testId="mcp-account-controls-error"
        onDismiss={(): void => setRowError(null)}
      />
      <DataTableFrame
        caption="Accounts"
        layout="fixed"
        testId="mcp-account-controls"
      >
        <DataTableHead>
          <DataTableHeaderCell>Account</DataTableHeaderCell>
          <DataTableHeaderCell align="right" width="18rem">
            Status
          </DataTableHeaderCell>
        </DataTableHead>
        <DataTableBody>
          {ordered.map((connection) => {
            const isDefault = connection === defaultAccount;
            const name = listedAccountName(connection, serverName);
            const stalePending =
              connection.id === addRecovery?.stalePendingId ||
              connectionRecovery?.isPending(connection.configId) === true;
            return (
              <McpAccountRow
                key={connection.id}
                dataTestId={`mcp-account-row-${connection.id}`}
                name={name}
                badges={
                  isDefault && several ? (
                    <Badge
                      tone="neutral"
                      data-testid="mcp-account-default-badge"
                    >
                      Default
                    </Badge>
                  ) : null
                }
                description={
                  stalePending
                    ? 'Login status needs a refresh'
                    : accountStatus(connection)
                }
                statusTone={accountStatusTone(connection)}
                open={connection === selectedAccount}
                collapsible={collapsible}
                disabled={locked}
                note={deviceEffectNote(
                  deviceEffects?.[connection.id],
                  serverName,
                )}
                menu={(nameId): ReactNode => {
                  const menu = (
                    <CustomizeRowMenu
                      entryName={name}
                      entryNameId={nameId}
                      idPrefix={`mcp-account-${connection.id}`}
                      items={[
                        ...menuItems(connection, isDefault),
                        ...(connection === selectedAccount
                          ? Object.values(rowItems).flat()
                          : []),
                      ]}
                      testId={`mcp-account-menu-${connection.id}`}
                    />
                  );
                  const signInAction =
                    signInAccount && !stalePending
                      ? accountSignInAction(connection)
                      : undefined;
                  if (!signInAccount || !signInAction) return menu;
                  return (
                    <span className="inline-flex items-center gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={locked}
                        aria-describedby={nameId}
                        data-testid={`mcp-account-sign-in-${connection.id}`}
                        onClick={(): void => {
                          void run(() => signInAccount(connection), false);
                        }}
                      >
                        {mcpConnectActionButtonLabel(signInAction, 'idle')}
                      </Button>
                      {menu}
                    </span>
                  );
                }}
                details={details}
                contributeMenuItems={contributeMenuItems}
                onOpen={(): void =>
                  onSelect?.({ kind: 'account', id: connection.id })
                }
              />
            );
          })}
          {device ? (
            <McpAccountRow
              dataTestId="mcp-account-row-device"
              name="This device"
              badges={
                <Badge tone="neutral" data-testid="mcp-account-device-badge">
                  Local
                </Badge>
              }
              description="Set up only on this computer"
              open={deviceSelected}
              collapsible={collapsible}
              disabled={locked}
              details={details}
              contributeMenuItems={contributeMenuItems}
              onOpen={(): void => onSelect?.({ kind: 'device' })}
            />
          ) : null}
        </DataTableBody>
      </DataTableFrame>
      {addAccount && dialog?.kind === 'add' && !addRecovery ? (
        <RenameDialog
          title={addLabel}
          label="Account name"
          initialValue={
            firstBesideDevice
              ? serverName
              : `${serverName} ${connections.length + 1}`
          }
          helperText={`Shown wherever this account is listed, such as its workspace name. You log in to ${serverName} next.`}
          maxLength={ACCOUNT_MCP_LABEL_MAX_LENGTH}
          submitLabel="Continue"
          busy={busy || addBusy}
          error={error}
          dataTestId="mcp-account-add-dialog"
          onSubmit={(value): void => {
            const label = value.trim();
            if (!label) {
              setError('Enter a name for this account.');
              return;
            }
            void run(
              () =>
                addPlacement ? addAccount(label, addChoice) : addAccount(label),
              true,
            );
          }}
          onClose={(): void => setDialog(null)}
        >
          {addPlacement ? (
            <McpSignInPlacementPicker
              offer={{
                scopeLabel: addPlacement.scopeLabel,
                holderName: placementHolderName(
                  addPlacement.holderConnectionId,
                  connections,
                  serverName,
                ),
                choice: addChoice,
                onChoice: setAddChoice,
              }}
              disabled={busy || addBusy}
              testId="mcp-account-add-placement"
            />
          ) : null}
        </RenameDialog>
      ) : null}
      {actions && dialog?.kind === 'rename' ? (
        <RenameDialog
          title="Rename account"
          label="Account name"
          initialValue={
            connections.find(
              (connection) => connection.id === dialog.connectionId,
            )?.label ?? ''
          }
          helperText="Leave it empty to use the default name."
          maxLength={ACCOUNT_MCP_LABEL_MAX_LENGTH}
          submitLabel="Save"
          busy={busy}
          error={error}
          dataTestId="mcp-account-rename-dialog"
          onSubmit={(value): void => {
            const label = value.trim();
            void run(
              () =>
                actions.renameAccount(
                  dialog.connectionId,
                  label === '' ? null : label,
                ),
              true,
            );
          }}
          onClose={(): void => setDialog(null)}
        />
      ) : null}
      {actions && dialog?.kind === 'remove' && removing ? (
        <ConfirmDialog
          title={
            <>
              Remove{' '}
              <span className={REPLAY_BLOCK_CLASS}>
                {listedAccountName(removing, serverName)}
              </span>
              ?
            </>
          }
          message={
            removing === defaultAccount && several
              ? 'Its login is deleted, and projects and chats set to use it stop using it. Another account becomes the default.'
              : 'Its login is deleted, and projects and chats set to use it stop using it.'
          }
          confirmLabel="Remove account"
          busyLabel="Removing…"
          busy={busy}
          {...(errorRecorded
            ? { errorMessage: error, errorRecordingDisabled: true as const }
            : { errorMessage: error, errorSource: 'mcp-account-remove' })}
          destructive
          dataTestId="mcp-account-remove-dialog"
          confirmTestId="mcp-account-remove-confirm"
          onConfirm={(): void => {
            setError(null);
            void run(
              () => actions.removeAccount(dialog.connectionId),
              true,
              (): boolean => actions.removeFailureRecorded?.() === true,
            );
          }}
          onCancel={(): void => setDialog(null)}
        />
      ) : null}
    </ComponentSection>
  );
  return (
    <>
      {recoveryNotice}
      {placementNotice}
      {controls}
    </>
  );
}
