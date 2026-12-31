import {
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
  skillEntryId,
  type CatalogEntry,
  type CatalogHarnessId,
  type CatalogSkillRow,
} from '@canopy/protocol/canopy-core';

export type CloudCapabilityState =
  | { readonly kind: 'ready'; readonly cloudEntryId: string }
  | {
      readonly kind: 'needs_upload';
      readonly reason: 'not_uploaded' | 'changed';
      readonly action: 'publish_skill' | 'publish_plugin' | 'copy_mcp_server';
      readonly cloudEntryId: string | null;
    }
  | { readonly kind: 'needs_sign_in'; readonly cloudEntryId: string }
  | {
      readonly kind: 'desktop_only';
      readonly online: boolean;
      readonly cloudEntryId: string | null;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: CloudCapabilityUnavailableReason;
    };

export type CloudCapabilityUnavailableReason =
  | 'desktop_builtin'
  | 'local_project'
  | 'cloud_unavailable'
  | 'harness_unsupported';

export interface CloudCapabilityRow {
  readonly name: string;
  readonly localEntry: CatalogEntry | null;
  readonly cloudEntry: CatalogEntry | null;
  readonly state: CloudCapabilityState;
}

export type CloudCapabilityNeedsUpload = Extract<
  CloudCapabilityState,
  { readonly kind: 'needs_upload' }
>;

export type CloudCapabilityUploadRow = CloudCapabilityRow & {
  readonly localEntry: CatalogEntry;
  readonly state: CloudCapabilityNeedsUpload;
};

export function needsCloudUpload(
  row: CloudCapabilityRow,
): row is CloudCapabilityUploadRow {
  return row.localEntry !== null && row.state.kind === 'needs_upload';
}

export interface CloudCapabilityRowsInput {
  readonly local: readonly CatalogEntry[];
  readonly localSkills: readonly CatalogSkillRow[];
  readonly cloud: readonly CatalogEntry[];
  readonly harness: CatalogHarnessId;
  readonly thisDesktopUploads?: boolean;
  readonly bundledMarketplaceIds?: ReadonlySet<string>;
}

const CAPABILITY_KINDS: ReadonlySet<CatalogEntry['kind']> = new Set([
  'skill',
  'plugin',
  'mcp_server',
]);

function fromCloud(entry: CatalogEntry): CloudCapabilityState {
  if (entry.availability === 'available')
    return { kind: 'ready', cloudEntryId: entry.entryId };
  if (entry.availability === 'auth_required')
    return { kind: 'needs_sign_in', cloudEntryId: entry.entryId };
  if (
    entry.content.kind === 'mcp_server' &&
    entry.content.connectionState === 'desktop_only'
  )
    return { kind: 'desktop_only', online: false, cloudEntryId: entry.entryId };
  return { kind: 'unavailable', reason: 'cloud_unavailable' };
}

function pluginLoads(entry: CatalogEntry, harness: CatalogHarnessId): boolean {
  if (entry.content.kind !== 'plugin') return true;
  const facts = entry.content.harnesses?.[harness];
  return facts !== undefined && facts.supported && facts.enabled;
}

function pluginSkillLoads(
  skill: CatalogEntry,
  entries: readonly CatalogEntry[],
  harness: CatalogHarnessId,
): boolean {
  const owners = entries.filter(
    (entry) =>
      entry.content.kind === 'plugin' &&
      Object.values(entry.content.harnesses ?? {}).some((facts) =>
        facts.members.some(
          (member) => member.kind === 'skill' && member.name === skill.name,
        ),
      ),
  );
  return owners.length === 1 && pluginLoads(owners[0], harness);
}

function loadsIn(
  entry: CatalogEntry,
  entries: readonly CatalogEntry[],
  harness: CatalogHarnessId,
): boolean {
  return entry.kind === 'skill' && entry.source === 'plugin'
    ? pluginSkillLoads(entry, entries, harness)
    : pluginLoads(entry, harness);
}

const HARNESS_UNSUPPORTED: CloudCapabilityState = {
  kind: 'unavailable',
  reason: 'harness_unsupported',
};

function fromCloudFor(
  entry: CatalogEntry,
  cloud: readonly CatalogEntry[],
  harness: CatalogHarnessId,
): CloudCapabilityState {
  return loadsIn(entry, cloud, harness)
    ? fromCloud(entry)
    : HARNESS_UNSUPPORTED;
}

interface RowScope {
  readonly local: readonly CatalogEntry[];
  readonly cloud: readonly CatalogEntry[];
  readonly cloudById: ReadonlyMap<string, CatalogEntry>;
  readonly harness: CatalogHarnessId;
  readonly thisDesktopUploads: boolean;
  readonly bundledMarketplaceIds: ReadonlySet<string>;
}

function skillState(
  entry: CatalogEntry,
  skill: CatalogSkillRow | undefined,
  scope: RowScope,
): { state: CloudCapabilityState; cloudEntry: CatalogEntry | null } {
  const { cloud, cloudById } = scope;
  if (entry.source === 'workspace')
    return {
      state: { kind: 'unavailable', reason: 'local_project' },
      cloudEntry: null,
    };
  if (skill?.origin === 'builtin' || entry.source === 'bundled') {
    const twin = cloud.find(
      (candidate) =>
        candidate.kind === 'skill' &&
        (candidate.source === 'bundled' || candidate.source === 'remote') &&
        candidate.name === entry.name,
    );
    return twin === undefined
      ? {
          state: { kind: 'unavailable', reason: 'desktop_builtin' },
          cloudEntry: null,
        }
      : { state: fromCloud(twin), cloudEntry: twin };
  }
  if (entry.source === 'plugin') return pluginState(entry, scope);
  const share = skill?.cloudShare;
  const linked =
    share === undefined
      ? undefined
      : cloudById.get(
          skillEntryId({
            sourceId: CLOUD_CUSTOM_SKILL_SOURCE_ID,
            skillName: share.remoteId,
          }),
        );
  if (share === undefined || linked === undefined)
    return {
      state: {
        kind: 'needs_upload',
        reason: 'not_uploaded',
        action: 'publish_skill',
        cloudEntryId: null,
      },
      cloudEntry: null,
    };
  const inStep =
    share.localContentHash !== null &&
    share.localContentHash === share.linkedContentHash;
  return {
    state: inStep
      ? fromCloud(linked)
      : {
          kind: 'needs_upload',
          reason: 'changed',
          action: 'publish_skill',
          cloudEntryId: linked.entryId,
        },
    cloudEntry: linked,
  };
}

function uploadedCopy(
  entry: CatalogEntry,
  scope: RowScope,
): CatalogEntry | undefined {
  const ref =
    entry.content.kind === 'plugin' ? entry.content.selectionRef : undefined;
  if (!scope.thisDesktopUploads || ref === undefined) return undefined;
  return scope.cloud.find((candidate) => {
    const upload =
      candidate.content.kind === 'plugin'
        ? candidate.content.uploadedFromThisDesktop
        : undefined;
    return (
      upload !== undefined &&
      upload.sourcePluginKey === ref.pluginName &&
      upload.sourceMarketplaceId === ref.marketplaceId
    );
  });
}

function pluginState(
  entry: CatalogEntry,
  scope: RowScope,
): { state: CloudCapabilityState; cloudEntry: CatalogEntry | null } {
  const twin = scope.cloudById.get(entry.entryId) ?? uploadedCopy(entry, scope);
  if (twin !== undefined)
    return {
      state: fromCloudFor(twin, scope.cloud, scope.harness),
      cloudEntry: twin,
    };
  const marketplaceId =
    entry.content.kind === 'plugin'
      ? entry.content.selectionRef?.marketplaceId
      : undefined;
  if (
    marketplaceId !== undefined &&
    scope.bundledMarketplaceIds.has(marketplaceId)
  )
    return {
      state: { kind: 'unavailable', reason: 'desktop_builtin' },
      cloudEntry: null,
    };
  return {
    state: loadsIn(entry, scope.local, scope.harness)
      ? {
          kind: 'needs_upload',
          reason: 'not_uploaded',
          action: 'publish_plugin',
          cloudEntryId: null,
        }
      : HARNESS_UNSUPPORTED,
    cloudEntry: null,
  };
}

function mcpServerState(
  entry: CatalogEntry,
  cloudById: ReadonlyMap<string, CatalogEntry>,
  cloud: readonly CatalogEntry[],
): { state: CloudCapabilityState; cloudEntry: CatalogEntry | null } {
  const content = entry.content.kind === 'mcp_server' ? entry.content : null;
  const connectionId = content?.authIntegrationId ?? null;
  const twin =
    cloudById.get(entry.entryId) ??
    (connectionId === null
      ? undefined
      : cloud.find(
          (candidate) =>
            candidate.content.kind === 'mcp_server' &&
            candidate.content.authIntegrationId === connectionId,
        ));
  if (twin !== undefined) return { state: fromCloud(twin), cloudEntry: twin };
  if (
    content?.transport === 'stdio' ||
    content?.connectionState === 'desktop_only'
  )
    return {
      state: { kind: 'desktop_only', online: false, cloudEntryId: null },
      cloudEntry: null,
    };
  return {
    state: {
      kind: 'needs_upload',
      reason: 'not_uploaded',
      action: 'copy_mcp_server',
      cloudEntryId: null,
    },
    cloudEntry: null,
  };
}

function displayName(entry: CatalogEntry): string {
  const configName =
    entry.content.kind === 'mcp_server' ? entry.content.configName : undefined;
  return configName && configName !== entry.name
    ? `${entry.name} / ${configName}`
    : entry.name;
}

export function cloudCapabilityRows(
  input: CloudCapabilityRowsInput,
): CloudCapabilityRow[] {
  const cloud = input.cloud.filter((entry) => CAPABILITY_KINDS.has(entry.kind));
  const cloudById = new Map(cloud.map((entry) => [entry.entryId, entry]));
  const skills = new Map(
    input.localSkills.map((skill) => [skill.entryId, skill]),
  );
  const scope: RowScope = {
    local: input.local,
    cloud,
    cloudById,
    harness: input.harness,
    thisDesktopUploads: input.thisDesktopUploads === true,
    bundledMarketplaceIds: input.bundledMarketplaceIds ?? new Set(),
  };
  const claimed = new Set<string>();
  const rows: CloudCapabilityRow[] = [];
  for (const entry of input.local) {
    if (!CAPABILITY_KINDS.has(entry.kind)) continue;
    const mapped =
      entry.kind === 'skill'
        ? skillState(entry, skills.get(entry.entryId), scope)
        : entry.kind === 'mcp_server'
          ? mcpServerState(entry, cloudById, cloud)
          : pluginState(entry, scope);
    if (mapped.cloudEntry !== null) claimed.add(mapped.cloudEntry.entryId);
    rows.push({
      name: displayName(entry),
      localEntry: entry,
      cloudEntry: mapped.cloudEntry,
      state: mapped.state,
    });
  }
  for (const entry of cloud) {
    if (claimed.has(entry.entryId)) continue;
    rows.push({
      name: displayName(entry),
      localEntry: null,
      cloudEntry: entry,
      state: fromCloudFor(entry, cloud, input.harness),
    });
  }
  return rows;
}
