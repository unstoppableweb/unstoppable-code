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

/**
 * What a host does for the account controls (CAN-6226). Each call answers
 * `null` once the change is saved and the host's list refreshed, or the
 * sentence to show when it could not be.
 */
export interface McpAccountActionsPort {
  /**
   * Starts signing in to another account of the server, named `label`. The
   * host owns the sign-in (a browser tab, an embedded page) as for Connect.
   * Absent where the host can't start one (a connector only the desktop can
   * sign in to); the existing accounts stay manageable. `placement` is where
   * the person chose to use it, when the list offered the choice (CAN-8552).
   */
  readonly addAccount?: (
    label: string,
    placement?: PlacementChoice,
  ) => Promise<string | null>;
  /**
   * Runs as the Add name dialog opens, before {@link addAccount}, so a host
   * can note what the person is adding under (their signed-in account) and
   * refuse a submit made under another.
   */
  readonly beginAddAccount?: () => void;
  /**
   * Starts the sign-in of an account that isn't connected, from its own row:
   * one still waiting on its first sign-in (opening the page again when it
   * was missed), one that needs reconnecting, or one signed out. The host
   * owns the sign-in as for Connect. Absent where the host can't start one.
   */
  readonly signInAccount?: (
    connection: AccountMcpConnection,
  ) => Promise<string | null>;
  /** Renames an account; `null` clears the name. */
  readonly renameAccount: (
    connectionId: string,
    label: string | null,
  ) => Promise<string | null>;
  /** Makes an account the person's default for its server. */
  readonly makeDefault: (connectionId: string) => Promise<string | null>;
  /**
   * Deletes an account from the person's cloud account, with its sign-in.
   * Another account becomes the default when the default goes.
   */
  readonly removeAccount: (connectionId: string) => Promise<string | null>;
  /**
   * The host already recorded the failure its last `removeAccount` answered,
   * so the confirmation shows it without recording it again. A host without
   * it leaves the recording to the confirmation.
   */
  readonly removeFailureRecorded?: () => boolean;
}

/** The row the detail describes: one of the accounts, or the device copy. */
export type McpAccountSelection =
  | { readonly kind: 'account'; readonly id: string }
  | { readonly kind: 'device' };

/**
 * What a chat on this computer does with an account a project or chat picked,
 * when a device file has the connector key as its id: the resolver reads that
 * file first and runs the configuration with the account's id from it
 * (`replaced`), or leaves the server out when the file has no such enabled
 * configuration (`skipped`). The host decides; this list only says so.
 */
export type McpAccountDeviceEffect = 'replaced' | 'skipped';

/** By account id, the accounts whose picks a device file changes. */
export type McpAccountDeviceEffects = Readonly<
  Partial<Record<string, McpAccountDeviceEffect>>
>;

/** The note on an account a device copy changes, naming no one. */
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

/** A short word for where an account's sign-in stands. */
/** The dot before an account's state: connected, waiting on you, or idle. */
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

/**
 * The row's own sign-in action, for an account that is on but not connected;
 * `undefined` for one that is connected or turned off.
 */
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

/**
 * The account's name in this list. The first account, made before accounts
 * could be named, sits on the `default` configuration; it reads as the
 * connector rather than "Default", which the badge beside the actual default
 * would contradict.
 */
function listedAccountName(
  connection: AccountMcpConnection,
  serverName: string,
): string {
  if (!connection.label?.trim() && connection.configId === 'default')
    return serverName;
  return accountMcpAccountName(connection);
}

/** The holder of all projects as the list names it, if any. */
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

/**
 * One row of the list. With more than one row its name is a disclosure:
 * opening it selects it, and the open row shows the host's details below its
 * name. The open row stays open; another row's toggle moves the selection.
 */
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
  /** An account's connection state, as the dot before its status. */
  statusTone?: DotTone;
  note?: string;
  open: boolean;
  collapsible: boolean;
  disabled: boolean;
  /** The row's menu, given the id of the element showing its name. */
  menu?: (nameId: string) => ReactNode;
  details: ReactNode;
  onOpen: () => void;
  /** Adds the open row's details' items to its menu. */
  contributeMenuItems: AccountRowSlots['contributeMenuItems'];
}): JSX.Element {
  const bodyId = useId();
  const nameId = useId();
  // Where the open row's details put a word on its status line and a button
  // beside its menu (CAN-8552).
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
  // A failed test says so in place of the state (its words come from the
  // details), in red.
  const failed = open && checkFailed;
  // The dot sits as far from its words as in the connector list's health
  // (McpRowHealth), the app's dot-and-label pair.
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
      {/* A name the person gave the account, often an email. */}
      <span id={nameId} className={REPLAY_BLOCK_CLASS}>
        {name}
      </span>
      {badges}
    </span>
  );
  const body = open && details ? details : null;
  // The open row's details draw their parts into the row through the slots
  // above. They stay mounted in one host node, which sits in a row of its
  // own only while it shows something (an error, the web status), and
  // otherwise out of sight with only its screen reader text (CAN-8552).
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
          // Only a row with a menu can take the details' items.
          menu ? (
            <AccountRowDetails slots={slots}>{body}</AccountRowDetails>
          ) : (
            body
          ),
          host,
        )
      : null;
  // One line: the name and its projects (the open row's, CAN-8552) on the
  // left; its state, test and menu on the right.
  return (
    <>
      <DataTableRow verticalAlign="middle" data-testid={dataTestId}>
        <DataTableCell rowHeader tone="primary" overflow="wrap">
          {/* The row keeps its top-aligned rows' inset, centred. */}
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
        {/* Its state, then the open row's test and the menu (CAN-8552). */}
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

/**
 * Whether details show a person anything: text or a control outside screen
 * reader only text. Their parts drawn into the row have left the host.
 */
function showsSomething(node: HTMLElement): boolean {
  const copy = node.cloneNode(true);
  if (!(copy instanceof HTMLElement)) return false;
  for (const hidden of copy.querySelectorAll('.sr-only')) hidden.remove();
  return (
    (copy.textContent ?? '').trim() !== '' ||
    copy.querySelector('input, textarea, select, button, a[href]') !== null
  );
}

/**
 * Every account a person holds for one connector, in one list (CAN-6226),
 * each row naming the account, marking the default of several and saying
 * whether it is connected, with Make default, Rename and Remove in its menu
 * and Add another account on the list's own row. The row the detail describes is
 * open and holds the host's `details` (its health, placement, connection and
 * projects), so an account's facts and actions sit inside its own row. The
 * desktop adds its device copy as one more row. Shown on desktop and web
 * wherever the connection detail is; it renders nothing when the person
 * holds no account, unless their only connection is the copy on this device
 * (`deviceCopy`): the list then offers Add a cloud account beside its row, so
 * the connector can reach cloud chats and their other devices too. A saved
 * Add can still offer recovery while there are no rows to show.
 */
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
  /** The connector's name, for the default account and a new account's name. */
  serverName: string;
  /** This person's accounts of the connector. */
  connections: readonly AccountMcpConnection[];
  /** The row the detail describes; the default account when null. */
  selected: McpAccountSelection | null;
  actions: McpAccountActionsPort | null | undefined;
  /** Shows another row's details. Without it only the selected row lists. */
  onSelect?: (selection: McpAccountSelection) => void;
  /** The selected row's details, drawn inside that row. */
  details: ReactNode;
  /** Lists the desktop's copy on this computer as its own row. */
  device?: boolean;
  /** Notes on the accounts a device file named after the connector changes. */
  deviceEffects?: McpAccountDeviceEffects;
  /**
   * The person holds only a copy of the connector on this device, listed as
   * its `device` row. With no account, the list then offers adding the first
   * one beside it.
   */
  deviceCopy?: boolean;
  disabled?: boolean;
  /**
   * An added account is still signing in. Add another account waits for it,
   * so a retry can't start a second sign-in under the same name; removing the
   * waiting account cancels it.
   */
  addPending?: boolean;
  /** The Add request is still submitting. */
  addBusy?: boolean;
  /** Account-list recovery while a previously saved Add still owns the lock. */
  addRecovery?: {
    readonly refreshing: boolean;
    readonly unconfirmed?: true;
    readonly refresh: () => void;
    /** The saved account whose pending status is waiting for a new read. */
    readonly stalePendingId?: string;
  };
  /**
   * Where Add another account may put the new account (CAN-8552): offered in
   * its dialog, starting from Specific projects when an account exists.
   */
  addPlacement?: {
    readonly scopeLabel: string;
    /** The account all projects use now, named as this list names it. */
    readonly holderConnectionId: string | null;
    /**
     * Reads the scope's claim again as Add opens (a Projects save may have
     * changed it); the host offers nothing until that read answers.
     */
    readonly refresh?: () => void;
  } | null;
  /** What a sign-in's "All projects" choice came to, above the list. */
  placementNotice?: ReactNode;
  /** A completed sign-in whose account list still needs to be reconciled. */
  connectionRecovery?: {
    readonly refreshing: boolean;
    readonly refresh: () => void;
    readonly isPending: (configId: string) => boolean;
  };
}): JSX.Element | null {
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [addChoice, setAddChoice] = useState<PlacementChoice>('specific');
  // Items the open row's details add to its menu, such as Disconnect.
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
  // The host recorded the failure the remove confirmation shows.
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
  // Only a device copy: the first account is a cloud one, added beside it.
  const firstBesideDevice = connections.length === 0 && deviceCopy;
  if (connections.length === 0 && !(firstBesideDevice && actions))
    return recoveryNotice;
  const several = connections.length > 1;
  const addLabel = firstBesideDevice ? 'Add a cloud account' : 'Add account';
  // One account is always the default: the flagged one, else the `default`
  // configuration, else the oldest, as the run itself picks it.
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
        // Asked as the attempt fails, while it is still the host's last.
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
        ? // Says what a cloud account adds over the device copy, which
          // stays as it is. Never "connected": the copy may not be
          // signed in yet.
          `Only on this device. Add a cloud account so cloud chats and your other devices can use ${serverName} too.`
        : undefined;
  const controls = (
    <ComponentSection
      title="Accounts"
      testId="mcp-accounts-section"
      action={
        addAccount ? (
          // A quiet text link, so the heading keeps the row (CAN-8552).
          <span className="text-s">
            <Button
              variant="link"
              disabled={locked || addPending || addBusy || Boolean(addRecovery)}
              data-testid="mcp-account-add"
              onClick={(): void => {
                setError(null);
                actions?.beginAddAccount?.();
                addPlacement?.refresh?.();
                // The first account goes to all projects; another one starts
                // on Specific projects, so the one all projects use stays.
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
                  // The trigger reads the replay-blocked name by reference, so
                  // the account's label never sits in its own attribute.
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
                  // A waiting or signed-out account signs in from its own row,
                  // so a sign-in page that never opened, or was closed, is one
                  // click away without leaving the list.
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
              // Its own copy of the server's setup, outside the person's account.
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
          // The name tells this account apart from the others, for example
          // its workspace; the person can rename it later.
          title={addLabel}
          label="Account name"
          // The first account needs no number to tell it apart.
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
            // Each attempt's failure is a new sighting, even with the same text.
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
