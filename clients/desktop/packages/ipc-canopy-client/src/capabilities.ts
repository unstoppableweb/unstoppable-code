import type {
  CanopyCapabilities,
  FileSystemAccessLevel,
  PipelineCapability,
  SettingsScope,
  WorkspaceCreationCapability,
  WorkspaceSettingsCapability,
  WorktreeRemovalCapability,
} from '@canopy/app-core';
import {
  REMOTE_COMMAND_CHANNELS,
  REMOTE_EVENT_CHANNELS,
  REMOTE_MEMBER_CHANNELS,
  REMOTE_QUERY_CHANNELS,
  remoteOperationChannelUse,
  type RemoteCapabilityRequirement,
  type RemoteOperationChannels,
} from '@canopy/protocol/remote-control/channels';
import type { IpcCanopyClientPorts } from './ports';

export type CapabilityLimit = Partial<CanopyCapabilities>;

type BooleanCapability = {
  [K in keyof CanopyCapabilities]-?: NonNullable<
    CanopyCapabilities[K]
  > extends boolean
    ? K
    : never;
}[keyof CanopyCapabilities];

const FILE_ACCESS_ORDER: readonly FileSystemAccessLevel[] = [
  'none',
  'read',
  'read-write',
];
const PIPELINE_ORDER: readonly PipelineCapability[] = [
  'read-only',
  'crud-only',
  'execute',
];
const SETTINGS_ORDER: readonly SettingsScope[] = ['api-keys-only', 'full'];
const WORKSPACE_CREATION_ORDER: readonly WorkspaceCreationCapability[] = [
  false,
  'remote-clone',
  'full',
];
const WORKSPACE_SETTINGS_ORDER: readonly WorkspaceSettingsCapability[] = [
  false,
  'full',
];
const REMOVAL_ORDER: readonly WorktreeRemovalCapability[] = [
  false,
  'archive',
  'delete',
];

function lowest<T>(order: readonly T[], base: T, limit: T | undefined): T {
  if (limit === undefined) return base;
  return order.indexOf(limit) < order.indexOf(base) ? limit : base;
}

function lowestOptional<T>(
  order: readonly T[],
  base: T | undefined,
  limit: T | undefined,
): T | undefined {
  if (base === undefined) return undefined;
  return lowest(order, base, limit);
}

function denyBoolean(
  capabilities: CanopyCapabilities,
  key: BooleanCapability,
): CanopyCapabilities {
  return { ...capabilities, [key]: false };
}

function intersectOne(
  base: CanopyCapabilities,
  limit: CapabilityLimit,
): CanopyCapabilities {
  let result: CanopyCapabilities = {
    ...base,
    fileSystemAccess: lowest(
      FILE_ACCESS_ORDER,
      base.fileSystemAccess,
      limit.fileSystemAccess,
    ),
    pipelines: lowest(PIPELINE_ORDER, base.pipelines, limit.pipelines),
    settingsScope: lowest(
      SETTINGS_ORDER,
      base.settingsScope,
      limit.settingsScope,
    ),
    workspaceCreation: lowestOptional(
      WORKSPACE_CREATION_ORDER,
      base.workspaceCreation,
      limit.workspaceCreation,
    ),
    workspaceSettings: lowestOptional(
      WORKSPACE_SETTINGS_ORDER,
      base.workspaceSettings,
      limit.workspaceSettings,
    ),
    workspaceRemoval: lowestOptional(
      REMOVAL_ORDER,
      base.workspaceRemoval,
      limit.workspaceRemoval,
    ),
    worktreeRemoval: lowestOptional(
      REMOVAL_ORDER,
      base.worktreeRemoval,
      limit.worktreeRemoval,
    ),
    ...(base.chatWorkflows !== undefined
      ? {
          chatWorkflows: {
            ...base.chatWorkflows,
            ...Object.fromEntries(
              Object.entries(limit.chatWorkflows ?? {}).filter(
                ([, value]) => value === false,
              ),
            ),
          },
        }
      : {}),
    ...(base.sharedArtifacts !== undefined
      ? { sharedArtifacts: narrowSharedArtifacts(base.sharedArtifacts, limit) }
      : {}),
  };
  for (const [key, value] of Object.entries(limit)) {
    if (value === false && isBooleanCapability(base, key)) {
      result = denyBoolean(result, key);
    }
  }
  return result;
}

function narrowSharedArtifacts(
  base: NonNullable<CanopyCapabilities['sharedArtifacts']>,
  limit: CapabilityLimit,
): NonNullable<CanopyCapabilities['sharedArtifacts']> {
  const view = base.view && limit.sharedArtifacts?.view !== false;
  const create = view && base.create && limit.sharedArtifacts?.create !== false;
  return {
    create,
    view,
    ...(base.live === undefined
      ? {}
      : { live: view && base.live && limit.sharedArtifacts?.live !== false }),
    ...(base.rename === undefined
      ? {}
      : {
          rename:
            view && base.rename && limit.sharedArtifacts?.rename !== false,
        }),
  };
}

function isBooleanCapability(
  base: CanopyCapabilities,
  key: string,
): key is BooleanCapability {
  const value: unknown = Reflect.get(base, key);
  return value === undefined || typeof value === 'boolean';
}

export function intersectCanopyCapabilities(
  base: CanopyCapabilities,
  ...limits: readonly CapabilityLimit[]
): CanopyCapabilities {
  return limits.reduce<CanopyCapabilities>(intersectOne, base);
}

function boolRequirements(
  requirements: readonly RemoteCapabilityRequirement[] | undefined,
): string[] {
  return (requirements ?? []).flatMap((requirement) =>
    typeof requirement === 'string' ? [requirement] : [],
  );
}

function usable(
  entry: RemoteOperationChannels,
  authorized: ReadonlySet<string>,
): boolean {
  const own = remoteOperationChannelUse({
    ...entry,
    branches: (entry.branches ?? []).filter(
      (branch) => boolRequirements(branch.requires).length === 0,
    ),
  });
  const ownNeeded = [...own.invoke, ...own.listen];
  const use = remoteOperationChannelUse(entry);
  const needed =
    ownNeeded.length > 0 ? ownNeeded : [...use.invoke, ...use.listen];
  return (
    needed.length === 0 || needed.some((channel) => authorized.has(channel))
  );
}

export function capabilityLimitForChannels(
  authorized: ReadonlySet<string>,
): CapabilityLimit {
  const gated = new Map<string, boolean>();
  const entries: RemoteOperationChannels[] = [
    ...Object.values(REMOTE_QUERY_CHANNELS),
    ...Object.values(REMOTE_COMMAND_CHANNELS),
    ...Object.values(REMOTE_EVENT_CHANNELS),
    ...Object.values(REMOTE_MEMBER_CHANNELS),
  ];
  const gate = (
    requires: readonly RemoteCapabilityRequirement[] | undefined,
    reachable: boolean,
  ): void => {
    for (const key of boolRequirements(requires)) {
      gated.set(key, (gated.get(key) ?? false) || reachable);
    }
  };
  for (const entry of entries) {
    gate(entry.requires, usable(entry, authorized));
    for (const branch of entry.branches ?? []) {
      if (branch.requires === undefined) continue;
      const needed = [...(branch.invoke ?? []), ...(branch.listen ?? [])];
      if (needed.length === 0) continue;
      gate(
        branch.requires,
        needed.some((channel) => authorized.has(channel)),
      );
    }
  }
  const limit: Record<string, boolean> = {};
  for (const [key, reachable] of gated) {
    if (!reachable) limit[key] = false;
  }
  return limitFromRecord(limit);
}

function filesOnlyCapabilities(base: CanopyCapabilities): CanopyCapabilities {
  const browsing = intersectCanopyCapabilities(
    base,
    capabilityLimitForChannels(new Set()),
    {
      fileSystemAccess: 'read',
      pipelines: 'read-only',
      chatSend: false,
      chatTabCreation: false,
      chatAttachments: false,
      chatDeliveryEditTokens: false,
      workspaceCreation: false,
      workspaceSettings: false,
      workspaceRemoval: false,
      worktreeRemoval: false,
      worktreeBranching: false,
      worktreePinning: false,
    },
  );
  return {
    ...browsing,
    activitySectionIds: [],
    ...(base.claudeModSurface === true ? { claudeModSurface: true } : {}),
  };
}

export function withFilesOnlyLimits(
  ports: IpcCanopyClientPorts,
): IpcCanopyClientPorts {
  const { filesOnly } = ports;
  if (filesOnly === undefined) return ports;
  const browsing = filesOnlyCapabilities(ports.capabilities);
  return {
    ...ports,
    get capabilities(): CanopyCapabilities {
      return filesOnly() === undefined ? ports.capabilities : browsing;
    },
    deliveryEditTokensSupported: (): boolean =>
      filesOnly() === undefined &&
      ports.deliveryEditTokensSupported?.() === true,
  };
}

function limitFromRecord(denied: Record<string, boolean>): CapabilityLimit {
  let limit: CapabilityLimit = {};
  for (const key of Object.keys(denied)) {
    limit = denyLimit(limit, key);
  }
  return limit;
}

const BOOLEAN_PROBE: CanopyCapabilities = {
  localExecution: false,
  terminalPty: false,
  fileSystemAccess: 'none',
  voice: false,
  settingsScope: 'api-keys-only',
  pipelines: 'read-only',
  routing: 'url',
  overviewNotifications: false,
};

function denyLimit(limit: CapabilityLimit, key: string): CapabilityLimit {
  return isBooleanCapability(BOOLEAN_PROBE, key)
    ? { ...limit, [key]: false }
    : limit;
}
