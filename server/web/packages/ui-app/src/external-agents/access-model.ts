import { EXTERNAL_AGENT_TOOL_GROUPS } from '@canopy/protocol/external-agents';
import type {
  ExternalAgentAccess,
  ExternalAgentAccessGroup,
  ExternalAgentAccessTool,
  ExternalAgentConnectionDetail,
  ExternalAgentDesktop,
  ExternalAgentOrganization,
  ExternalAgentServer,
  ExternalAgentToolGroup,
} from '@canopy/protocol/external-agents';
import type {
  AgentAccessGroupRow,
  AgentAccessLevel,
  AgentAccessPreset,
  AgentAccessToolRow,
  AgentToolMarker,
} from '@canopy/ui-shared/components';

export interface AccessModelSource {
  readonly server: ExternalAgentServer;
  readonly groups: readonly ExternalAgentAccessGroup[];
  readonly initialLevels?: Partial<
    Record<ExternalAgentToolGroup, AgentAccessLevel>
  >;
}

export interface AccessFormState {
  readonly preset: AgentAccessPreset;
  readonly levels: Partial<Record<ExternalAgentToolGroup, AgentAccessLevel>>;
  readonly destructiveGroups: readonly ExternalAgentToolGroup[];
  readonly disabledTools: readonly string[];
  readonly enabledDefaultOff: readonly string[];
  readonly organizations: {
    readonly mode: 'all' | 'selected';
    readonly organizationIds: readonly string[];
  };
  readonly hosts: AccessHostsState;
}

export type AccessDeviceChoice = 'all' | 'selected' | 'none';

export interface AccessHostsState {
  readonly managed: boolean;
  readonly devices: AccessDeviceChoice;
  readonly remoteIds: readonly string[];
  readonly exposeNames: boolean;
}

export const MANAGED_HOST_ID = 'linux-managed';

export const ACCOUNT_HOSTS: ExternalAgentAccess['hosts'] = {
  managed: false,
  connected: { mode: 'selected', remoteIds: [] },
  exposeNames: false,
};

export const NEW_TASKS_HOSTS: ExternalAgentAccess['hosts'] = {
  managed: true,
  connected: { mode: 'selected', remoteIds: [] },
  exposeNames: false,
};

export function initialAccessHostsState(): AccessHostsState {
  return {
    managed: NEW_TASKS_HOSTS.managed,
    devices: 'selected',
    remoteIds: [],
    exposeNames: NEW_TASKS_HOSTS.exposeNames,
  };
}

export function accessHostsStateFromAccess(
  hosts: ExternalAgentAccess['hosts'],
): AccessHostsState {
  return {
    managed: hosts.managed,
    devices:
      hosts.connected.mode === 'all'
        ? 'all'
        : hosts.connected.remoteIds.length > 0
          ? 'selected'
          : 'none',
    remoteIds: [...hosts.connected.remoteIds],
    exposeNames: hosts.exposeNames,
  };
}

export type AccessPresetLevels = Partial<
  Record<ExternalAgentToolGroup, 'read' | 'write'>
>;

export function organizationChoiceUnavailable(
  organization: Pick<ExternalAgentOrganization, 'unavailableReason'>,
  selection: {
    readonly selected: boolean;
    readonly initiallySelected: boolean;
  },
): boolean {
  return (
    organization.unavailableReason !== null &&
    !selection.selected &&
    !selection.initiallySelected
  );
}

const ORGANIZATION_GROUPS: readonly ExternalAgentToolGroup[] = [
  'digests',
  'usage',
  'billing',
  'org',
  'library',
  'work',
  'memory',
];

const EXTERNAL_AGENT_TOOL_GROUP_SET: ReadonlySet<string> = new Set(
  EXTERNAL_AGENT_TOOL_GROUPS,
);

const DESTRUCTIVE_GROUP_COPY: Partial<
  Record<
    ExternalAgentToolGroup,
    { readonly label: string; readonly description: string }
  >
> = {
  org: {
    label: 'Allow removing members and teams',
    description: 'Each removal still asks you to confirm it.',
  },
  library: {
    label: 'Allow deleting library items',
    description: 'Each deletion still asks you to confirm it.',
  },
};

const UNVERIFIED_DESTRUCTIVE_WARNING =
  "This agent isn't verified. Allow this only if you trust it.";

function groupLevel(
  source: AccessModelSource,
  levels: Partial<Record<ExternalAgentToolGroup, AgentAccessLevel>>,
  groupId: ExternalAgentToolGroup,
): AgentAccessLevel {
  return levels[groupId] ?? source.initialLevels?.[groupId] ?? 'off';
}

function effectiveGroupLevel(
  group: ExternalAgentAccessGroup,
  level: AgentAccessLevel,
): AgentAccessLevel {
  if (group.unavailableReason !== null) return 'off';
  if (group.minimum === 'read' && level === 'off') return 'read';
  if (!group.writable && level === 'write') return 'read';
  return level;
}

function accessRank(access: 'read' | 'write'): number {
  return access === 'read' ? 1 : 2;
}

function levelRank(level: AgentAccessLevel): number {
  if (level === 'read') return 1;
  if (level === 'write') return 2;
  return 0;
}

function markerList(tool: ExternalAgentAccessTool): AgentToolMarker[] {
  const markers: AgentToolMarker[] = [];
  if (tool.markers.spendsCredits) markers.push('spendsCredits');
  if (tool.markers.sendsEmail) markers.push('sendsEmail');
  if (tool.markers.publicEffect) markers.push('publicEffect');
  if (tool.markers.actsOnRemote) markers.push('actsOnRemote');
  return markers;
}

function toggleName<Name extends string>(
  names: readonly Name[],
  name: Name,
  included: boolean,
): Name[] {
  const next = names.filter((candidate) => candidate !== name);
  return included ? [...next, name] : next;
}

function availableToolNames(source: AccessModelSource): Set<string> {
  return new Set(
    source.groups.flatMap((group) =>
      group.unavailableReason === null
        ? [...group.tools.map((tool) => tool.name), ...group.destructiveTools]
        : [],
    ),
  );
}

export function accessPresets(groups: readonly ExternalAgentAccessGroup[]): {
  read: AccessPresetLevels;
  write: AccessPresetLevels;
} {
  const read: AccessPresetLevels = {};
  const write: AccessPresetLevels = {};

  for (const group of groups) {
    if (group.unavailableReason !== null) continue;
    read[group.id] = 'read';
    write[group.id] = group.writable ? 'write' : 'read';
  }

  return { read, write };
}

export function matchingPreset(
  source: AccessModelSource,
  levels: Partial<Record<ExternalAgentToolGroup, AgentAccessLevel>>,
  presets: {
    readonly read: AccessPresetLevels;
    readonly write: AccessPresetLevels;
  },
  destructiveGroups: readonly ExternalAgentToolGroup[] = [],
): AgentAccessPreset {
  if (destructiveGroups.length > 0) return 'custom';

  for (const preset of ['read', 'write'] as const) {
    const matches = source.groups.every((group) => {
      const currentLevel = effectiveGroupLevel(
        group,
        groupLevel(source, levels, group.id),
      );
      const presetLevel = presets[preset][group.id] ?? 'off';
      return currentLevel === presetLevel;
    });
    if (matches) return preset;
  }
  return 'custom';
}

export function applyAccessPreset(
  state: AccessFormState,
  source: AccessModelSource,
  presets: {
    readonly read: AccessPresetLevels;
    readonly write: AccessPresetLevels;
  },
  preset: AgentAccessPreset,
): AccessFormState {
  if (preset === 'custom') return state;

  const levels: Partial<Record<ExternalAgentToolGroup, AgentAccessLevel>> = {};
  for (const group of source.groups) {
    levels[group.id] = presets[preset][group.id] ?? 'off';
  }

  return {
    ...state,
    preset,
    levels,
    destructiveGroups: [],
    disabledTools: [],
    enabledDefaultOff: [],
  };
}

export function setAccessGroupLevel(
  state: AccessFormState,
  source: AccessModelSource,
  groupId: ExternalAgentToolGroup,
  level: AgentAccessLevel,
): AccessFormState {
  const group = source.groups.find((candidate) => candidate.id === groupId);
  if (group === undefined) return state;

  const effectiveLevel = effectiveGroupLevel(group, level);

  return {
    ...state,
    preset: 'custom',
    ...(effectiveLevel === 'write'
      ? {}
      : {
          destructiveGroups: state.destructiveGroups.filter(
            (candidate) => candidate !== groupId,
          ),
        }),
    levels: {
      ...state.levels,
      [groupId]: effectiveLevel,
    },
  };
}

export function setAccessDestructive(
  state: AccessFormState,
  source: AccessModelSource,
  groupId: string,
  enabled: boolean,
): AccessFormState {
  const group = source.groups.find((candidate) => candidate.id === groupId);
  if (
    group === undefined ||
    !group.destructive ||
    effectiveGroupLevel(group, groupLevel(source, state.levels, group.id)) !==
      'write'
  ) {
    return state;
  }

  return {
    ...state,
    preset: 'custom',
    destructiveGroups: toggleName(state.destructiveGroups, group.id, enabled),
  };
}

export function setAccessToolEnabled(
  state: AccessFormState,
  tool: ExternalAgentAccessTool,
  enabled: boolean,
): AccessFormState {
  return {
    ...state,
    preset: 'custom',
    ...(tool.defaultOff
      ? {
          enabledDefaultOff: toggleName(
            state.enabledDefaultOff,
            tool.name,
            enabled,
          ),
        }
      : {
          disabledTools: toggleName(state.disabledTools, tool.name, !enabled),
        }),
  };
}

export function countAccessTools(source: AccessModelSource): number {
  return source.groups.reduce(
    (count, group) =>
      count + group.tools.length + group.destructiveTools.length,
    0,
  );
}

function hostsAllowTool(
  source: AccessModelSource,
  state: AccessFormState,
  tool: ExternalAgentAccessTool,
): boolean {
  if (source.server !== 'tasks' || tool.hosts === null) return true;
  const hosts = buildHosts(source, state, true);
  const connected =
    hosts.connected.mode === 'all' || hosts.connected.remoteIds.length > 0;
  return (
    (tool.hosts.managed && hosts.managed) || (tool.hosts.connected && connected)
  );
}

export function countEnabledAccessTools(
  source: AccessModelSource,
  state: AccessFormState,
): number {
  const disabled = new Set(state.disabledTools);
  const enabledDefaultOff = new Set(state.enabledDefaultOff);
  const destructiveGroups = new Set(state.destructiveGroups);

  return source.groups.reduce((count, group) => {
    if (group.unavailableReason !== null) return count;
    const level = effectiveGroupLevel(
      group,
      groupLevel(source, state.levels, group.id),
    );
    return (
      count +
      group.tools.filter((tool) => {
        if (disabled.has(tool.name)) return false;
        if (!hostsAllowTool(source, state, tool)) return false;
        if (tool.defaultOff && !enabledDefaultOff.has(tool.name)) return false;
        return levelRank(level) >= accessRank(tool.access);
      }).length +
      (group.destructive && level === 'write' && destructiveGroups.has(group.id)
        ? group.destructiveTools.filter((name) => !disabled.has(name)).length
        : 0)
    );
  }, 0);
}

export function toAccessEditorGroups(
  source: AccessModelSource,
  state: AccessFormState,
  options: { readonly verified?: boolean } = {},
): AgentAccessGroupRow[] {
  const disabled = new Set(state.disabledTools);
  const enabledDefaultOff = new Set(state.enabledDefaultOff);

  return source.groups.map((group) => {
    const level = effectiveGroupLevel(
      group,
      groupLevel(source, state.levels, group.id),
    );
    const levels: AgentAccessLevel[] =
      group.unavailableReason !== null
        ? ['off']
        : group.minimum === 'read'
          ? ['read']
          : ['off', 'read'];
    if (group.unavailableReason === null && group.writable) {
      levels.push('write');
    }

    const tools: AgentAccessToolRow[] = group.tools.map((tool) => {
      const hostAllowed = hostsAllowTool(source, state, tool);
      return {
        name: tool.name,
        title: tool.title,
        access: tool.access,
        defaultOff: tool.defaultOff,
        markers: markerList(tool),
        enabled:
          hostAllowed &&
          !disabled.has(tool.name) &&
          (!tool.defaultOff || enabledDefaultOff.has(tool.name)) &&
          levelRank(level) >= accessRank(tool.access),
        available:
          hostAllowed &&
          group.unavailableReason === null &&
          levelRank(level) >= accessRank(tool.access),
      };
    });

    const destructiveCopy = DESTRUCTIVE_GROUP_COPY[group.id];

    return {
      id: group.id,
      label: group.label,
      description: group.description,
      level,
      levels,
      ...(group.writeUnavailableReason === null
        ? {}
        : { writeUnavailableReason: group.writeUnavailableReason }),
      ...(group.unavailableReason === null
        ? {}
        : { unavailableReason: group.unavailableReason }),
      ...(group.destructive &&
      level === 'write' &&
      destructiveCopy !== undefined
        ? {
            destructive: {
              ...destructiveCopy,
              enabled: state.destructiveGroups.includes(group.id),
              ...(options.verified === false
                ? { warning: UNVERIFIED_DESTRUCTIVE_WARNING }
                : {}),
            },
          }
        : {}),
      tools,
    };
  });
}

export function showsAccessOrganizations(
  source: AccessModelSource,
  state: AccessFormState,
): boolean {
  return (
    source.server === 'account' &&
    source.groups.some(
      (group) =>
        ORGANIZATION_GROUPS.includes(group.id) &&
        group.unavailableReason === null &&
        effectiveGroupLevel(
          group,
          groupLevel(source, state.levels, group.id),
        ) !== 'off',
    )
  );
}

function tasksGroupLevel(
  source: AccessModelSource,
  state: AccessFormState,
): AgentAccessLevel {
  if (source.server !== 'tasks') return 'off';
  const group = source.groups.find((candidate) => candidate.id === 'tasks');
  if (group === undefined) return 'off';
  return effectiveGroupLevel(group, groupLevel(source, state.levels, group.id));
}

function usesAccessHosts(
  source: AccessModelSource,
  state: AccessFormState,
): boolean {
  return tasksGroupLevel(source, state) !== 'off';
}

export function showsAccessHosts(
  source: AccessModelSource,
  state: AccessFormState,
  options: { readonly keepUnusedScope?: boolean } = {},
): boolean {
  return (
    usesAccessHosts(source, state) || accessHostsMissing(source, state, options)
  );
}

export function showsAccessDevices(
  source: AccessModelSource,
  remoteControlEnabled: boolean,
): boolean {
  return remoteControlEnabled && source.server === 'tasks';
}

export function devicesWriteAccess(
  source: AccessModelSource,
  state: AccessFormState,
  remoteControlEnabled: boolean,
): boolean {
  return (
    remoteControlEnabled &&
    tasksGroupLevel(source, state) === 'write' &&
    state.hosts.devices !== 'none'
  );
}

export const MAX_ACCESS_DESKTOPS = 500;

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

export function setAccessManagedHost(
  state: AccessFormState,
  managed: boolean,
): AccessFormState {
  return { ...state, hosts: { ...state.hosts, managed } };
}

export function setAccessExposeNames(
  state: AccessFormState,
  exposeNames: boolean,
): AccessFormState {
  return { ...state, hosts: { ...state.hosts, exposeNames } };
}

export function setAccessDeviceChoice(
  state: AccessFormState,
  devices: AccessDeviceChoice,
): AccessFormState {
  return { ...state, hosts: { ...state.hosts, devices } };
}

export function setAccessDeviceSelected(
  state: AccessFormState,
  remoteId: string,
  selected: boolean,
): AccessFormState {
  const remaining = uniqueIds(
    state.hosts.remoteIds.filter((candidate) => candidate !== remoteId),
  );
  if (selected && remaining.length >= MAX_ACCESS_DESKTOPS) return state;
  return {
    ...state,
    hosts: {
      ...state.hosts,
      remoteIds: selected ? [...remaining, remoteId] : remaining,
    },
  };
}

function connectedHosts(
  hosts: AccessHostsState,
): ExternalAgentAccess['hosts']['connected'] {
  if (hosts.devices === 'all') return { mode: 'all', remoteIds: [] };
  if (hosts.devices === 'none') return { mode: 'selected', remoteIds: [] };
  return { mode: 'selected', remoteIds: uniqueIds(hosts.remoteIds) };
}

function buildHosts(
  source: AccessModelSource,
  state: AccessFormState,
  keepUnusedScope: boolean,
): ExternalAgentAccess['hosts'] {
  if (source.server !== 'tasks') return ACCOUNT_HOSTS;
  if (!usesAccessHosts(source, state) && !keepUnusedScope) {
    return NEW_TASKS_HOSTS;
  }
  return {
    managed: state.hosts.managed,
    connected: connectedHosts(state.hosts),
    exposeNames: state.hosts.exposeNames,
  };
}

export function accessHostsMissing(
  source: AccessModelSource,
  state: AccessFormState,
  options: { readonly keepUnusedScope?: boolean } = {},
): boolean {
  if (source.server !== 'tasks') return false;
  const hosts = buildHosts(source, state, options.keepUnusedScope === true);
  return (
    !hosts.managed &&
    hosts.connected.mode === 'selected' &&
    hosts.connected.remoteIds.length === 0
  );
}

export const HOSTS_REQUIRED_MESSAGE = 'Choose at least one host.';

export interface DesktopAccessRow {
  readonly desktop: ExternalAgentDesktop;
  readonly selected: boolean;
}

export interface DesktopAccessRows {
  readonly available: readonly DesktopAccessRow[];
  readonly unavailableIds: readonly string[];
}

export function desktopAccessRows(
  desktops: readonly ExternalAgentDesktop[] | null,
  remoteIds: readonly string[],
): DesktopAccessRows {
  const selected = new Set(remoteIds);
  if (desktops === null) return { available: [], unavailableIds: [] };
  const paired = new Set(desktops.map((desktop) => desktop.remoteId));
  return {
    available: desktops.map((desktop) => ({
      desktop,
      selected: selected.has(desktop.remoteId),
    })),
    unavailableIds: uniqueIds(remoteIds).filter((id) => !paired.has(id)),
  };
}

export function buildAccess(
  source: AccessModelSource,
  state: AccessFormState,
  options: {
    keepUnusedScope?: boolean;
  } = {},
): ExternalAgentAccess {
  const groups: ExternalAgentAccess['groups'] = {};
  for (const group of source.groups) {
    if (group.unavailableReason !== null) continue;
    const level = effectiveGroupLevel(
      group,
      groupLevel(source, state.levels, group.id),
    );
    if (level !== 'off') {
      groups[group.id] =
        level === 'write' &&
        group.destructive &&
        state.destructiveGroups.includes(group.id)
          ? 'destructive'
          : level;
    }
  }

  const toolNames = availableToolNames(source);
  const disabledTools = state.disabledTools.filter((name) =>
    toolNames.has(name),
  );
  const enabledDefaultOff = state.enabledDefaultOff.filter((name) =>
    toolNames.has(name),
  );
  const organizationAccess = showsAccessOrganizations(source, state);

  const keep = options.keepUnusedScope === true;
  return {
    groups,
    disabledTools,
    enabledDefaultOff,
    organizations:
      (organizationAccess && source.server === 'account') || keep
        ? {
            mode: state.organizations.mode,
            organizationIds:
              state.organizations.mode === 'all'
                ? []
                : [...state.organizations.organizationIds],
          }
        : { mode: 'all', organizationIds: [] },
    hosts: buildHosts(source, state, keep),
  };
}

export function accessFormStateFromDetail(
  detail: ExternalAgentConnectionDetail,
): AccessFormState {
  const levels: Partial<Record<ExternalAgentToolGroup, AgentAccessLevel>> = {};
  const destructiveGroups: ExternalAgentToolGroup[] = [];
  for (const group of detail.groups) {
    const currentAccess = detail.current.groups[group.id] ?? 'off';
    if (currentAccess === 'destructive') destructiveGroups.push(group.id);
    levels[group.id] = effectiveGroupLevel(
      group,
      currentAccess === 'destructive' ? 'write' : currentAccess,
    );
  }

  const model: AccessModelSource = {
    server: detail.server,
    groups: detail.groups,
  };
  const preset =
    detail.current.disabledTools.length > 0 ||
    detail.current.enabledDefaultOff.length > 0
      ? 'custom'
      : matchingPreset(
          model,
          levels,
          accessPresets(detail.groups),
          destructiveGroups,
        );

  return {
    preset,
    levels,
    destructiveGroups,
    disabledTools: [...detail.current.disabledTools],
    enabledDefaultOff: [...detail.current.enabledDefaultOff],
    organizations: {
      mode: detail.current.organizations.mode,
      organizationIds: [...detail.current.organizations.organizationIds],
    },
    hosts:
      detail.server === 'tasks'
        ? accessHostsStateFromAccess(detail.current.hosts)
        : accessHostsStateFromAccess(ACCOUNT_HOSTS),
  };
}

export function isExternalAgentToolGroup(
  value: string,
): value is ExternalAgentToolGroup {
  return EXTERNAL_AGENT_TOOL_GROUP_SET.has(value);
}
