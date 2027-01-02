import {
  capabilitySetupItemKey,
  type CatalogProjectSetupItem,
} from '@canopy/protocol/canopy-core';
import {
  normalizePinnedShareablePluginRef,
  type PinnedShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type { InstalledOrganizationItem } from '@canopy/desktop-shared/lib/organization-capabilities';
import { organizationSkillSourceId } from '@canopy/desktop-shared/lib/organization-capabilities';

export interface OrganizationInstallDeps {
  getSharedSkill(id: string): Promise<{
    readonly name: string;
    readonly rawSkill: string;
    readonly contentHash: string;
    readonly owner: { readonly type: string; readonly id?: string };
  }>;
  getSharedPluginRef(id: string): Promise<{
    readonly ref: ShareablePluginRef;
    readonly owner: { readonly type: string; readonly id?: string };
  }>;
  importMarketplacePlugin(
    ref: PinnedShareablePluginRef,
  ): Promise<{ marketplaceId: string; pluginName: string } | null>;
  agentsEnabled(): boolean;
  agentsSettledOff(): boolean;
  importOrganizationAgent(
    id: string,
    organizationId: string,
    organizationCopy?: string,
  ): Promise<{
    agentId: string;
    existedBefore: boolean;
    updated?: boolean;
  } | null>;
  removeOrganizationAgent(agentId: string): Promise<boolean>;
  publishAgentChanges(): Promise<void>;
  writeSkill(
    sourceId: string,
    skillName: string,
    rawSkill: string,
  ): Promise<void>;
  listSkills(sourceId: string): Promise<string[]>;
  removeSkill(sourceId: string, skillName: string): Promise<void>;
  skillExists(sourceId: string, skillName: string): Promise<boolean>;
}

const SLUG_MAX = 48;

export function organizationSkillName(name: string, id: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
  const suffix = id
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 8)
    .toLowerCase();
  return `${slug || 'skill'}-${suffix || 'item'}`;
}

export function ownedByOrganization(
  owner: { readonly type: string; readonly id?: string },
  organizationId: string,
): boolean {
  return owner.type === 'organization' && owner.id === organizationId;
}

export async function installOrganizationItem(
  deps: OrganizationInstallDeps,
  organizationId: string,
  entry: CatalogProjectSetupItem,
  previous: InstalledOrganizationItem | undefined,
  createdAgents: ReadonlySet<string> = new Set(),
  onAgentCreated: (agentId: string) => Promise<void> = () => Promise.resolve(),
): Promise<InstalledOrganizationItem> {
  const { item, source } = entry;
  const key = capabilitySetupItemKey(item.ref);
  const base = { key, name: item.name, source } as const;
  try {
    switch (item.ref.kind) {
      case 'skill': {
        const detail = await deps.getSharedSkill(item.ref.id);
        if (!ownedByOrganization(detail.owner, organizationId))
          return { ...base, status: 'failed' };
        const sourceId = organizationSkillSourceId(organizationId);
        const skillName = organizationSkillName(detail.name, item.ref.id);
        if (
          previous?.status !== 'installed' ||
          previous.contentHash !== detail.contentHash ||
          previous.skillRef?.skillName !== skillName ||
          !(await deps.skillExists(sourceId, skillName))
        )
          await deps.writeSkill(sourceId, skillName, detail.rawSkill);
        return {
          ...base,
          status: 'installed',
          skillRef: { sourceId, skillName },
          contentHash: detail.contentHash,
        };
      }
      case 'plugin': {
        const detail = await deps.getSharedPluginRef(item.ref.id);
        if (!ownedByOrganization(detail.owner, organizationId))
          return { ...base, status: 'failed' };
        return pluginInstalled(
          base,
          await deps.importMarketplacePlugin(pinnedLinkRef(detail.ref)),
        );
      }
      case 'marketplacePlugin':
        return pluginInstalled(
          base,
          await deps.importMarketplacePlugin(item.ref.ref),
        );
      case 'agent':
        return await installOrganizationAgent(
          deps,
          organizationId,
          base,
          item.ref.id,
          previous,
          createdAgents,
          onAgentCreated,
        );
      case 'pipeline':
        return installOrganizationPipeline(deps, base, item.ref.id, previous);
    }
  } catch {
    return previous?.status === 'installed'
      ? previous
      : { ...base, status: 'failed' };
  }
}

function pinnedLinkRef(ref: ShareablePluginRef): PinnedShareablePluginRef {
  return 'revision' in ref ? normalizePinnedShareablePluginRef(ref) : ref;
}

function installOrganizationPipeline(
  deps: OrganizationInstallDeps,
  base: Pick<InstalledOrganizationItem, 'key' | 'name' | 'source'>,
  id: string,
  previous: InstalledOrganizationItem | undefined,
): InstalledOrganizationItem {
  if (!deps.agentsEnabled())
    return previous?.status === 'installed' && !deps.agentsSettledOff()
      ? previous
      : { ...base, status: 'unsupported' };
  return { ...base, status: 'installed', pipelineRef: { remoteId: id } };
}

async function installOrganizationAgent(
  deps: OrganizationInstallDeps,
  organizationId: string,
  base: Pick<InstalledOrganizationItem, 'key' | 'name' | 'source'>,
  id: string,
  previous: InstalledOrganizationItem | undefined,
  createdAgents: ReadonlySet<string>,
  onAgentCreated: (agentId: string) => Promise<void>,
): Promise<InstalledOrganizationItem> {
  if (!deps.agentsEnabled())
    return previous?.status === 'installed' && !deps.agentsSettledOff()
      ? previous
      : { ...base, status: 'unsupported' };
  const organizationCopy =
    previous?.status === 'installed' &&
    previous.agentRef?.createdByOrganization === true
      ? previous.agentRef.agentId
      : undefined;
  const imported = await deps.importOrganizationAgent(
    id,
    organizationId,
    organizationCopy,
  );
  if (imported === null) return { ...base, status: 'failed' };
  if (!imported.existedBefore) await onAgentCreated(imported.agentId);
  if (!imported.existedBefore || imported.updated === true)
    await deps.publishAgentChanges().catch(() => undefined);
  const createdByOrganization =
    !imported.existedBefore || createdAgents.has(imported.agentId);
  return {
    ...base,
    status: 'installed',
    agentRef: { agentId: imported.agentId, createdByOrganization },
  };
}

function pluginInstalled(
  base: Pick<InstalledOrganizationItem, 'key' | 'name' | 'source'>,
  ref: { marketplaceId: string; pluginName: string } | null,
): InstalledOrganizationItem {
  return ref
    ? {
        ...base,
        status: 'installed',
        pluginRef: {
          marketplaceId: ref.marketplaceId,
          pluginName: ref.pluginName,
        },
      }
    : { ...base, status: 'unsupported' };
}

export async function pruneOrganizationSkills(
  deps: Pick<OrganizationInstallDeps, 'listSkills' | 'removeSkill'>,
  organizationId: string,
  keep: ReadonlySet<string>,
): Promise<void> {
  const sourceId = organizationSkillSourceId(organizationId);
  for (const skillName of await deps.listSkills(sourceId)) {
    if (!keep.has(skillName)) await deps.removeSkill(sourceId, skillName);
  }
}
