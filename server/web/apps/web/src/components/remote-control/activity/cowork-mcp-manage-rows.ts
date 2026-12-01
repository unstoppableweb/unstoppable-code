import type { McpServersSectionItem } from '@canopy/ui-app';
import { mcpAuthStatusLabel } from '@canopy/ui-shared/lib';
import { accountMcpConnectionRequiresAuth } from '../chat/AccountMcpConnection';
import type { CoworkMcpServerItem } from './use-cowork-mcp-servers';

/**
 * Whether a server needs the user to sign in before chats can use it. A
 * stored connection's auth mode is what the broker found when it probed the
 * server, so it outranks the catalog's guess; without one the catalog
 * decides, and an unknown answer reads as needing sign-in, as the start flow
 * treats it.
 */
export type CoworkMcpAuthRequirement = 'none' | 'required';

export type CoworkMcpSignInState =
  /** The server needs no sign-in. */
  | 'not_needed'
  | 'signed_in'
  | 'signed_out'
  /**
   * The broker stopped serving the stored connection and needs the user
   * again: an expired sign-in, or a server without one to reconnect.
   */
  | 'expired';

export type CoworkMcpManageGroup = 'attention' | 'on' | 'off';

export type CoworkMcpManageFilter = 'all' | CoworkMcpManageGroup;

/** One row of the MCP servers dialog, derived from its account item. */
export interface CoworkMcpManageRow {
  readonly item: CoworkMcpServerItem;
  readonly auth: CoworkMcpAuthRequirement;
  readonly signIn: CoworkMcpSignInState;
  /** Chats can use the server: the switch's state. */
  readonly on: boolean;
  readonly group: CoworkMcpManageGroup;
  /** The pill beside the name of a row that needs the user. */
  readonly pill: string | null;
  /** The sign-in line after the description. */
  readonly status: string | null;
  /** The ⋯ menu: Switch account, Change endpoint and Sign out. */
  readonly hasMenu: boolean;
  readonly canChangeEndpoint: boolean;
  /** The server has more than one configuration, so the row names this one. */
  readonly showConfigName: boolean;
}

export const COWORK_MCP_NO_SIGN_IN_LABEL = 'No sign-in needed';
export const COWORK_MCP_SIGNED_IN_LABEL = 'Signed in';
export const COWORK_MCP_SIGN_IN_REQUIRED_LABEL = 'Sign-in required';
export const COWORK_MCP_SIGN_IN_EXPIRED_LABEL = 'Sign-in expired';
/** A server without sign-in that the broker stopped serving. */
export const COWORK_MCP_RECONNECT_REQUIRED_LABEL = 'Reconnect required';
export const COWORK_MCP_OFF_LABEL = 'Off';
export const COWORK_MCP_TURN_ON_LABEL = 'Turn on';

export const COWORK_MCP_MANAGE_GROUP_LABELS: Readonly<
  Record<CoworkMcpManageGroup, string>
> = {
  attention: 'Needs your attention',
  on: 'On',
  off: 'Off',
};

export const COWORK_MCP_MANAGE_FILTER_LABELS: Readonly<
  Record<CoworkMcpManageFilter, string>
> = {
  all: 'All',
  attention: 'Needs attention',
  on: 'On',
  off: 'Off',
};

/** A filter with nothing in it, while the search is empty. */
export const COWORK_MCP_MANAGE_FILTER_EMPTY_LABELS: Readonly<
  Record<Exclude<CoworkMcpManageFilter, 'all'>, string>
> = {
  attention: 'Nothing needs your attention.',
  on: 'No servers are on.',
  off: 'No servers are off.',
};

const GROUP_ORDER: readonly CoworkMcpManageGroup[] = ['attention', 'on', 'off'];

export function coworkMcpAuthRequirement(
  item: Pick<CoworkMcpServerItem, 'target' | 'connectionId'>,
): CoworkMcpAuthRequirement {
  return accountMcpConnectionRequiresAuth({
    ...(item.connectionId === undefined
      ? {}
      : { connectionId: item.connectionId }),
    ...(item.target.authMode === undefined
      ? {}
      : { authMode: item.target.authMode }),
    ...(item.target.connectionRequiresAuth === undefined
      ? {}
      : { connectionRequiresAuth: item.target.connectionRequiresAuth }),
  }) === false
    ? 'none'
    : 'required';
}

/** What the on/off and sign-in rules read from an account server. */
export type CoworkMcpServerFacts = Pick<
  CoworkMcpServerItem,
  'target' | 'connectionId' | 'turnedOff'
>;

export interface CoworkMcpServerState {
  readonly auth: CoworkMcpAuthRequirement;
  readonly signIn: CoworkMcpSignInState;
  /** Chats can use the server: the switch's state. */
  readonly on: boolean;
  readonly group: CoworkMcpManageGroup;
}

function signInState(
  facts: CoworkMcpServerFacts,
  auth: CoworkMcpAuthRequirement,
): CoworkMcpSignInState {
  // Checked first: a connection without sign-in can need reconnecting too,
  // and the broker serves neither until it is.
  if (facts.target.connectionState === 'reauth_required') return 'expired';
  if (auth === 'none') return 'not_needed';
  if (facts.target.connectionState === 'connected') return 'signed_in';
  return 'signed_out';
}

/** The state of an on server that needs reconnecting, by its sign-in. */
export function coworkMcpExpiredLabel(auth: CoworkMcpAuthRequirement): string {
  return auth === 'none'
    ? COWORK_MCP_RECONNECT_REQUIRED_LABEL
    : COWORK_MCP_SIGN_IN_EXPIRED_LABEL;
}

/**
 * Whether chats can use a server and what its sign-in needs. A server is on
 * while the broker serves its connection (signed in, or signed in before and
 * now expired) and the user has not turned it off; turning it off keeps the
 * sign-in. The broker serves no server that needs sign-in before one lands,
 * so the only on server that needs the user is one whose sign-in expired.
 */
export function coworkMcpServerState(
  facts: CoworkMcpServerFacts,
): CoworkMcpServerState {
  const auth = coworkMcpAuthRequirement(facts);
  const signIn = signInState(facts, auth);
  const served =
    facts.target.connectionState === 'connected' ||
    facts.target.connectionState === 'reauth_required';
  const on = served && !facts.turnedOff;
  const group: CoworkMcpManageGroup =
    on && signIn === 'expired' ? 'attention' : on ? 'on' : 'off';
  return { auth, signIn, on, group };
}

/**
 * The shared server-row fields the New Task sign-in strip and the sign-in
 * starts read, from the same state as the dialog: a server turned off reads
 * **Off** with **Turn on**, never Connected.
 */
export function coworkMcpItemStatus(
  facts: CoworkMcpServerFacts,
): Pick<
  McpServersSectionItem,
  'authStatus' | 'authStatusLabel' | 'canConnect' | 'connectActionLabel'
> {
  const { auth, signIn, on } = coworkMcpServerState(facts);
  if (on && signIn === 'expired')
    return {
      authStatus: 'expired',
      authStatusLabel: mcpAuthStatusLabel('expired'),
      canConnect: true,
    };
  if (on)
    return {
      authStatus: 'connected',
      authStatusLabel: mcpAuthStatusLabel('connected'),
      canConnect: false,
    };
  if (facts.turnedOff)
    return {
      authStatus: 'not_connected',
      authStatusLabel: COWORK_MCP_OFF_LABEL,
      connectActionLabel: COWORK_MCP_TURN_ON_LABEL,
      canConnect: true,
    };
  // A server that needs no sign-in is enabled rather than signed in
  // (docs/ux-writing.md, Account MCP connections).
  if (auth === 'none')
    return {
      authStatus: 'not_connected',
      authStatusLabel: 'Not enabled',
      connectActionLabel: 'Enable',
      canConnect: true,
    };
  return {
    authStatus: 'not_connected',
    authStatusLabel: mcpAuthStatusLabel('not_connected'),
    canConnect: true,
  };
}

/** The sign-in line; a row that needs the user says so in its pill. */
function signInStatus(
  item: CoworkMcpServerItem,
  signIn: CoworkMcpSignInState,
  auth: CoworkMcpAuthRequirement,
  attention: boolean,
): string | null {
  if (signIn === 'not_needed') return COWORK_MCP_NO_SIGN_IN_LABEL;
  if (signIn === 'signed_in')
    return item.endpoint === undefined
      ? COWORK_MCP_SIGNED_IN_LABEL
      : `${COWORK_MCP_SIGNED_IN_LABEL} · ${item.endpoint.label}`;
  if (attention) return null;
  return auth === 'none'
    ? COWORK_MCP_RECONNECT_REQUIRED_LABEL
    : COWORK_MCP_SIGN_IN_REQUIRED_LABEL;
}

/** The dialog's view of one account server ({@link coworkMcpServerState}). */
export function coworkMcpManageRow(
  item: CoworkMcpServerItem,
  showConfigName = false,
): CoworkMcpManageRow {
  const { auth, signIn, on, group } = coworkMcpServerState(item);
  const attention = group === 'attention';
  // Accounts to switch and sign out of exist only behind a sign-in.
  const hasMenu =
    item.connectionId !== undefined &&
    auth === 'required' &&
    (signIn === 'signed_in' || signIn === 'expired');
  return {
    item,
    auth,
    signIn,
    on,
    group,
    pill: attention ? coworkMcpExpiredLabel(auth) : null,
    status: signInStatus(item, signIn, auth, attention),
    hasMenu,
    canChangeEndpoint:
      hasMenu && (item.target.endpointOptions?.length ?? 0) > 1,
    showConfigName,
  };
}

/**
 * The server's name for controls and their accessible names, with its
 * configuration when the row shows one, so two rows never share a name.
 */
export function coworkMcpRowLabel(row: CoworkMcpManageRow): string {
  return row.showConfigName && row.item.configName !== undefined
    ? `${row.item.displayName} (${row.item.configName})`
    : row.item.displayName;
}

/** Every row, grouped (attention, on, off) and by name within each group. */
export function coworkMcpManageRows(
  items: readonly CoworkMcpServerItem[],
): CoworkMcpManageRow[] {
  const configsPerServer = new Map<string, number>();
  for (const item of items)
    configsPerServer.set(
      item.target.serverKey,
      (configsPerServer.get(item.target.serverKey) ?? 0) + 1,
    );
  return items
    .map((item) =>
      coworkMcpManageRow(
        item,
        (configsPerServer.get(item.target.serverKey) ?? 0) > 1,
      ),
    )
    .sort(
      (left, right) =>
        GROUP_ORDER.indexOf(left.group) - GROUP_ORDER.indexOf(right.group) ||
        left.item.displayName.localeCompare(right.item.displayName),
    );
}

export type CoworkMcpManageCounts = Readonly<
  Record<CoworkMcpManageFilter, number>
>;

export function coworkMcpManageCounts(
  rows: readonly CoworkMcpManageRow[],
): CoworkMcpManageCounts {
  const counts = { all: rows.length, attention: 0, on: 0, off: 0 };
  for (const row of rows) counts[row.group] += 1;
  return counts;
}

/**
 * The filter chips to offer: Needs attention only while something needs it.
 */
export function coworkMcpManageFilters(
  counts: CoworkMcpManageCounts,
): CoworkMcpManageFilter[] {
  return counts.attention > 0
    ? ['all', 'attention', 'on', 'off']
    : ['all', 'on', 'off'];
}

export interface CoworkMcpManageSection {
  readonly group: CoworkMcpManageGroup;
  readonly rows: readonly CoworkMcpManageRow[];
}

/**
 * Where each row sat when the dialog last laid out its list, by key in
 * display order with the group it was shown under. Toggling a row changes
 * the row, not its place, so the switch under the pointer stays the same
 * server until the search, the filter or the next opening lays it out anew.
 */
export interface CoworkMcpManageLayout {
  readonly id: string;
  readonly placed: ReadonlyMap<string, CoworkMcpManageGroup>;
}

export function coworkMcpManageLayout(
  id: string,
  rows: readonly CoworkMcpManageRow[],
): CoworkMcpManageLayout {
  return { id, placed: new Map(rows.map((row) => [row.item.key, row.group])) };
}

/**
 * The layout with the rows it has not placed yet (the catalog loaded or grew
 * after it was made) added in their own groups, after the rows it placed,
 * which keep their places. The same layout when there are none.
 */
export function coworkMcpManageLayoutWith(
  layout: CoworkMcpManageLayout,
  rows: readonly CoworkMcpManageRow[],
): CoworkMcpManageLayout {
  const added = rows.filter((row) => !layout.placed.has(row.item.key));
  if (added.length === 0) return layout;
  return {
    id: layout.id,
    placed: new Map([
      ...layout.placed,
      ...added.map((row): [string, CoworkMcpManageGroup] => [
        row.item.key,
        row.group,
      ]),
    ]),
  };
}

export interface CoworkMcpManageView {
  readonly sections: readonly CoworkMcpManageSection[];
  /** Rows the filter keeps, before the render limit. */
  readonly total: number;
}

/**
 * The live rows in the layout's places and groups, filtered by those groups
 * and capped at `limit`. A row the layout has not placed yet (the catalog
 * grew) follows the placed ones in its own group.
 */
export function coworkMcpManageView(
  rows: readonly CoworkMcpManageRow[],
  layout: CoworkMcpManageLayout,
  filter: CoworkMcpManageFilter,
  limit: number,
): CoworkMcpManageView {
  const live = new Map(rows.map((row) => [row.item.key, row]));
  const placed: { row: CoworkMcpManageRow; group: CoworkMcpManageGroup }[] = [];
  for (const [key, group] of layout.placed) {
    const row = live.get(key);
    if (row !== undefined) placed.push({ row, group });
  }
  for (const row of rows)
    if (!layout.placed.has(row.item.key))
      placed.push({ row, group: row.group });
  const kept =
    filter === 'all'
      ? placed
      : placed.filter((entry) => entry.group === filter);
  const shown = kept.slice(0, limit);
  return {
    total: kept.length,
    sections: GROUP_ORDER.flatMap((group) => {
      const inGroup = shown
        .filter((entry) => entry.group === group)
        .map((entry) => entry.row);
      return inGroup.length === 0 ? [] : [{ group, rows: inGroup }];
    }),
  };
}

export type CoworkMcpCardBadgeTone = 'attention' | 'neutral';

/** What the MCP Servers card shows for a server beside its name. */
export interface CoworkMcpCardView {
  readonly badge: {
    readonly label: string;
    readonly tone: CoworkMcpCardBadgeTone;
  } | null;
  readonly action: {
    readonly label: string;
    readonly mode: 'turn_on' | 'reconnect';
  } | null;
}

/**
 * The card speaks only when a server needs the user, from the same state as
 * the dialog: an expired sign-in, a server that is off, or one that needs a
 * sign-in before the chat can use it. A server that is on shows nothing.
 */
export function coworkMcpCardView(row: CoworkMcpManageRow): CoworkMcpCardView {
  if (row.group === 'attention')
    return {
      badge: { label: coworkMcpExpiredLabel(row.auth), tone: 'attention' },
      action: { label: 'Reconnect', mode: 'reconnect' },
    };
  if (row.on) return { badge: null, action: null };
  if (row.item.turnedOff || row.auth === 'none')
    return {
      badge: { label: COWORK_MCP_OFF_LABEL, tone: 'neutral' },
      action: { label: COWORK_MCP_TURN_ON_LABEL, mode: 'turn_on' },
    };
  return {
    badge: { label: COWORK_MCP_SIGN_IN_REQUIRED_LABEL, tone: 'attention' },
    action: { label: 'Sign in', mode: 'turn_on' },
  };
}
