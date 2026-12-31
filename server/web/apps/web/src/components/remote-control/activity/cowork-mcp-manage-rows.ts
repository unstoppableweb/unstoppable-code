import type { McpServersSectionItem } from '@canopy/ui-app';
import { mcpAuthStatusLabel } from '@canopy/ui-shared/lib';
import { accountMcpConnectionRequiresAuth } from '../chat/AccountMcpConnection';
import type { CoworkMcpServerItem } from './use-cowork-mcp-servers';

export type CoworkMcpAuthRequirement = 'none' | 'required';

export type CoworkMcpSignInState =
  | 'not_needed'
  | 'signed_in'
  | 'signed_out'
  | 'expired';

export type CoworkMcpManageGroup = 'attention' | 'on' | 'off';

export type CoworkMcpManageFilter = 'all' | CoworkMcpManageGroup;

export interface CoworkMcpManageRow {
  readonly item: CoworkMcpServerItem;
  readonly auth: CoworkMcpAuthRequirement;
  readonly signIn: CoworkMcpSignInState;
  readonly on: boolean;
  readonly group: CoworkMcpManageGroup;
  readonly pill: string | null;
  readonly status: string | null;
  readonly hasMenu: boolean;
  readonly canChangeEndpoint: boolean;
  readonly showConfigName: boolean;
}

export const COWORK_MCP_NO_SIGN_IN_LABEL = 'No login needed';
export const COWORK_MCP_SIGNED_IN_LABEL = 'Signed in';
export const COWORK_MCP_SIGN_IN_REQUIRED_LABEL = 'Login required';
export const COWORK_MCP_SIGN_IN_EXPIRED_LABEL = 'Login expired';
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

export type CoworkMcpServerFacts = Pick<
  CoworkMcpServerItem,
  'target' | 'connectionId' | 'turnedOff'
>;

export interface CoworkMcpServerState {
  readonly auth: CoworkMcpAuthRequirement;
  readonly signIn: CoworkMcpSignInState;
  readonly on: boolean;
  readonly group: CoworkMcpManageGroup;
}

function signInState(
  facts: CoworkMcpServerFacts,
  auth: CoworkMcpAuthRequirement,
): CoworkMcpSignInState {
  if (facts.target.connectionState === 'reauth_required') return 'expired';
  if (auth === 'none') return 'not_needed';
  if (facts.target.connectionState === 'connected') return 'signed_in';
  return 'signed_out';
}

export function coworkMcpExpiredLabel(auth: CoworkMcpAuthRequirement): string {
  return auth === 'none'
    ? COWORK_MCP_RECONNECT_REQUIRED_LABEL
    : COWORK_MCP_SIGN_IN_EXPIRED_LABEL;
}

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

export function coworkMcpManageRow(
  item: CoworkMcpServerItem,
  showConfigName = false,
): CoworkMcpManageRow {
  const { auth, signIn, on, group } = coworkMcpServerState(item);
  const attention = group === 'attention';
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

export function coworkMcpRowLabel(row: CoworkMcpManageRow): string {
  return row.showConfigName && row.item.configName !== undefined
    ? `${row.item.displayName} (${row.item.configName})`
    : row.item.displayName;
}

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
  readonly total: number;
}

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
    action: { label: 'Log in', mode: 'turn_on' },
  };
}
