import {
  getShareablePluginRefKey,
  MAX_WORKSPACE_TEMPLATE_MCP_SERVER_REFS,
  normalizeShareablePluginRef,
  type ShareablePluginRef,
  type SharedWorkspaceTemplateCustomSkill,
  type SharedWorkspaceTemplateDocument,
  type WorkspaceTemplateMcpServerRef,
} from '@canopy/protocol';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { CloudWorkspaceSettings } from '@/lib/cloud/cloud-service';
import { parseWorkspaceSettingsPatch } from '@/lib/cloud/workspace-settings-input';
import { parseSharedCollection } from '@/lib/collections/collection-parser';
import { cloudWorkspaceMarketplaceVisibilityWhere } from '@/lib/plugin-marketplaces/marketplace-service';
import { parseStoredMarketplaceSourceSpec } from '@/lib/plugin-marketplaces/snapshot-loader';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  buildCloudWorkspaceCustomSkillVisibilityWhere,
  buildCloudWorkspaceSkillCollectionVisibilityWhere,
  canMutateSharedResource,
} from '@/lib/shared-resources/shared-resource-auth';

interface CustomSkillPayload {
  externalId: string;
  name: string;
  rawSkill: string;
  packageId?: number;
}

interface MarketplacePayload {
  externalId: string;
  sourceSpec: unknown;
}

interface CollectionPayload {
  externalId: string;
  rawCollection: string;
}

export interface WorkspaceTemplateBuildDependencies {
  loadCustomSkills(externalIds: string[]): Promise<CustomSkillPayload[]>;
  loadMarketplaces(externalIds: string[]): Promise<MarketplacePayload[]>;
  loadCollections(externalIds: string[]): Promise<CollectionPayload[]>;
}

export interface BuiltWorkspaceTemplateDocument {
  document: SharedWorkspaceTemplateDocument;
  skillPackages: Array<{ clientKey: string; packageId: number }>;
  omitted: { mcpServers: boolean; unresolvedRefs: string[] };
}

export type WorkspaceTemplateSettingsDraft = Pick<
  CloudWorkspaceSettings,
  | 'name'
  | 'description'
  | 'color'
  | 'defaultAgentInstructions'
  | 'defaultPluginSelections'
  | 'startPage'
>;

export type AppliedWorkspaceTemplateSettingsDraft =
  | { ok: true; settings: CloudWorkspaceSettings }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function applyWorkspaceTemplateSettingsDraft(
  settings: CloudWorkspaceSettings,
  value: unknown,
): AppliedWorkspaceTemplateSettingsDraft {
  if (value === undefined) return { ok: true, settings };
  if (!isRecord(value)) {
    return { ok: false, error: 'invalid workspace template draft' };
  }
  const requiredFields = [
    'name',
    'description',
    'color',
    'defaultAgentInstructions',
    'defaultPluginSelections',
  ] as const;
  if (
    requiredFields.some(
      (field) => !Object.prototype.hasOwnProperty.call(value, field),
    )
  ) {
    return { ok: false, error: 'incomplete workspace template draft' };
  }
  const parsed = parseWorkspaceSettingsPatch(
    Object.fromEntries(requiredFields.map((field) => [field, value[field]])),
  );
  if (!parsed.ok) return parsed;
  return { ok: true, settings: { ...settings, ...parsed.patch } };
}

function marketplaceExternalId(sourceId: string): string | null {
  return sourceId.startsWith('marketplace:')
    ? sourceId.slice('marketplace:'.length)
    : null;
}

function githubRepo(sourceSpec: unknown): string | null {
  try {
    const source = parseStoredMarketplaceSourceSpec(sourceSpec);
    return source.type === 'github' ? `${source.owner}/${source.repo}` : null;
  } catch {
    return null;
  }
}

export async function buildWorkspaceTemplateDocument(
  settings: CloudWorkspaceSettings,
  dependencies: WorkspaceTemplateBuildDependencies,
): Promise<BuiltWorkspaceTemplateDocument> {
  const selections = settings.defaultPluginSelections ?? {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  const customIds = new Set(
    selections.skillRefs
      .filter((ref) => ref.sourceId === 'cloud-custom')
      .map((ref) => ref.skillName),
  );
  const marketplaceIds = new Set<string>();
  for (const ref of selections.skillRefs) {
    const id = marketplaceExternalId(ref.sourceId);
    if (id) marketplaceIds.add(id);
  }
  for (const ref of selections.pluginRefs) {
    const id = marketplaceExternalId(ref.marketplaceId);
    if (id) marketplaceIds.add(id);
  }

  const [directCustomRows, marketplaceRows, collectionRows] = await Promise.all(
    [
      dependencies.loadCustomSkills([...customIds]),
      dependencies.loadMarketplaces([...marketplaceIds]),
      dependencies.loadCollections([...selections.collectionIds]),
    ],
  );
  const parsedCollections = new Map<
    string,
    ReturnType<typeof parseSharedCollection>
  >();
  const collectionCustomIds = new Set<string>();
  for (const row of collectionRows) {
    try {
      const parsed = parseSharedCollection(row.rawCollection);
      parsedCollections.set(row.externalId, parsed);
      for (const item of parsed.document.items) {
        if (item.type === 'custom_skill' && 'skillId' in item) {
          collectionCustomIds.add(item.skillId);
        }
      }
    } catch {
      // The collection is reported as unresolved below, alongside missing
      // collection rows. Parsing here only discovers dependent custom skills.
    }
  }
  const collectionOnlyCustomIds = [...collectionCustomIds].filter(
    (externalId) => !customIds.has(externalId),
  );
  const collectionCustomRows =
    collectionOnlyCustomIds.length === 0
      ? []
      : await dependencies.loadCustomSkills(collectionOnlyCustomIds);
  const customs = new Map(
    [...directCustomRows, ...collectionCustomRows].map((row) => [
      row.externalId,
      row,
    ]),
  );
  const marketplaces = new Map(
    marketplaceRows.map((row) => [row.externalId, githubRepo(row.sourceSpec)]),
  );
  const collections = new Map(
    collectionRows.map((row) => [row.externalId, row]),
  );
  const plugins = new Map<string, ShareablePluginRef>();
  const customSkills = new Map<string, SharedWorkspaceTemplateCustomSkill>();
  const skillPackages = new Map<string, number>();
  const unresolved = new Set<string>();

  const addPlugin = (ref: ShareablePluginRef) => {
    const normalized = normalizeShareablePluginRef(ref);
    plugins.set(getShareablePluginRefKey(normalized), normalized);
  };
  const addCustom = (externalId: string) => {
    const row = customs.get(externalId);
    if (!row) {
      unresolved.add(`custom-skill:${externalId}`);
      return;
    }
    const clientKey = `custom:${externalId}`;
    customSkills.set(externalId, {
      clientKey,
      name: row.name,
      rawSkill: row.rawSkill,
    });
    if (row.packageId !== undefined) {
      skillPackages.set(clientKey, row.packageId);
    }
  };

  for (const ref of selections.skillRefs) {
    if (ref.sourceId === 'cloud-custom') {
      addCustom(ref.skillName);
    } else if (ref.sourceId === 'cloud-curated') {
      addPlugin({
        type: 'skill',
        source: { type: 'builtin', id: 'app' },
        skill_name: ref.skillName,
      });
    } else {
      const id = marketplaceExternalId(ref.sourceId);
      const repo = id ? marketplaces.get(id) : null;
      if (!id || !repo) unresolved.add(id ? `marketplace:${id}` : ref.sourceId);
      else {
        addPlugin({
          type: 'skill',
          source: { type: 'github', repo },
          skill_name: ref.skillName,
        });
      }
    }
  }
  for (const ref of selections.pluginRefs) {
    if (ref.marketplaceId === 'cloud-curated') {
      addPlugin({
        type: 'plugin',
        marketplace: { type: 'builtin', id: 'app' },
        plugin_name: ref.pluginName,
      });
    } else {
      const id = marketplaceExternalId(ref.marketplaceId);
      const repo = id ? marketplaces.get(id) : null;
      if (!id || !repo)
        unresolved.add(id ? `marketplace:${id}` : ref.marketplaceId);
      else {
        addPlugin({
          type: 'plugin',
          marketplace: { type: 'github', repo },
          plugin_name: ref.pluginName,
        });
      }
    }
  }

  for (const collectionId of selections.collectionIds) {
    const row = collections.get(collectionId);
    if (!row) {
      unresolved.add(`collection:${collectionId}`);
      continue;
    }
    try {
      const parsed = parsedCollections.get(collectionId);
      if (!parsed) throw new Error('Collection could not be parsed');
      for (const item of parsed.document.items) {
        if (item.type === 'custom_skill') {
          if ('skillId' in item) addCustom(item.skillId);
          else unresolved.add(`collection:${collectionId}`);
        } else addPlugin(item);
      }
    } catch {
      unresolved.add(`collection:${collectionId}`);
    }
  }

  // Cloud selections already name account servers by server key. Legacy
  // desktop `account:<connectionId>` refs cannot travel.
  const mcpServerRefs = new Map<string, WorkspaceTemplateMcpServerRef>();
  let omittedMcpServers = false;
  for (const ref of selections.mcpServerRefs ?? []) {
    if (
      ref.serverId.startsWith('account:') ||
      mcpServerRefs.size >= MAX_WORKSPACE_TEMPLATE_MCP_SERVER_REFS
    ) {
      omittedMcpServers = true;
      continue;
    }
    mcpServerRefs.set(JSON.stringify([ref.serverId, ref.configId]), {
      serverId: ref.serverId,
      configId: ref.configId,
    });
  }

  return {
    document: {
      version: 2,
      name: settings.name,
      description: settings.description ?? '',
      ...(settings.color === null ? {} : { color: settings.color }),
      instructions: settings.defaultAgentInstructions ?? '',
      plugins: [...plugins.values()],
      customSkills: [...customSkills.values()],
      starterPrompts: [],
      ...(settings.startPage === null || settings.startPage === undefined
        ? {}
        : { startPage: settings.startPage }),
      ...(mcpServerRefs.size > 0
        ? { mcpServerRefs: [...mcpServerRefs.values()] }
        : {}),
    },
    skillPackages: [...skillPackages].map(([clientKey, packageId]) => ({
      clientKey,
      packageId,
    })),
    omitted: {
      mcpServers: omittedMcpServers,
      unresolvedRefs: [...unresolved],
    },
  };
}

/**
 * Reads for building a workspace's template document. Refs resolve through
 * the source workspace's owner lanes (CAN-3458), exactly as its chats'
 * bundles do: the published document is public, so it must never inline
 * content from the author's other organizations.
 */
export function workspaceTemplateBuildDependencies(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  ownerOrganizationId: number | null,
  workspaceOwnerUserId: number | null = null,
  db: Prisma.TransactionClient = prisma,
): WorkspaceTemplateBuildDependencies {
  return {
    async loadCustomSkills(externalIds) {
      if (externalIds.length === 0) return [];
      const skills = await db.customSkill.findMany({
        where: {
          AND: [
            { externalId: { in: externalIds } },
            buildCloudWorkspaceCustomSkillVisibilityWhere(
              user,
              ownerOrganizationId,
              workspaceOwnerUserId,
            ),
          ],
        },
        select: {
          externalId: true,
          name: true,
          rawSkill: true,
          ownerType: true,
          ownerUserId: true,
          ownerOrganizationTeamId: true,
          ownerOrganizationId: true,
          createdByUserId: true,
          packageLink: { select: { packageId: true } },
        },
      });
      return skills
        .filter((skill) => canMutateSharedResource(user, skill))
        .map(({ externalId, name, rawSkill, packageLink }) => ({
          externalId,
          name,
          rawSkill,
          ...(packageLink ? { packageId: packageLink.packageId } : {}),
        }));
    },
    async loadMarketplaces(externalIds) {
      if (externalIds.length === 0) return [];
      return db.pluginMarketplace.findMany({
        where: {
          AND: [
            { externalId: { in: externalIds } },
            cloudWorkspaceMarketplaceVisibilityWhere(
              user,
              brandExternalId,
              ownerOrganizationId,
              workspaceOwnerUserId,
            ),
          ],
        },
        select: { externalId: true, sourceSpec: true },
      });
    },
    async loadCollections(externalIds) {
      if (externalIds.length === 0) return [];
      return db.skillCollection.findMany({
        where: {
          AND: [
            { externalId: { in: externalIds } },
            buildCloudWorkspaceSkillCollectionVisibilityWhere(
              user,
              ownerOrganizationId,
              workspaceOwnerUserId,
            ),
          ],
        },
        select: { externalId: true, rawCollection: true },
      });
    },
  };
}

export async function buildWorkspaceTemplateDocumentForUser(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  settings: CloudWorkspaceSettings,
  ownerOrganizationId: number | null,
  workspaceOwnerUserId: number | null = null,
  db: Prisma.TransactionClient = prisma,
): Promise<BuiltWorkspaceTemplateDocument> {
  return buildWorkspaceTemplateDocument(
    settings,
    workspaceTemplateBuildDependencies(
      user,
      brandExternalId,
      ownerOrganizationId,
      workspaceOwnerUserId,
      db,
    ),
  );
}
