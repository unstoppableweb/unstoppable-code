import { planCatalogAccountRows } from './catalog-account-rows';
import {
  CLOUD_CURATED_MCP_CONFIG_ID,
  CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
} from './cloud-capability-ids';
import { isMcpAccountConnectionsEnabled } from '@/lib/feature-flags/mcp-account-connections';
import { listConnections } from '@/lib/mcp-connections/service';
import type { RemoteControlMcpConnectionMetadata } from '@canopy/protocol/remote-control/shell';
import { resolveAccountMcpRef } from '@canopy/protocol/mcp-servers';
import { isDesktopServerKey } from '@/lib/mcp-connections/desktop-server-key';
import {
  desktopCatalogState,
  desktopServingByConnection,
  type DesktopServing,
} from '@/lib/mcp-connections/host-requests';
import {
  CLOUD_CURATED_SKILL_SOURCE_ID,
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
} from '@canopy/protocol/canopy-core';
import {
  curatedMcpDesktopOnly,
  curatedMcpRequiresConnection,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import {
  buildCapabilityCatalogProjection,
  isCapabilityCatalogProjection,
  type CapabilityCatalogProjection,
} from './capability-catalog-projection';
import { hashRawSkill } from '@/lib/skills/skill-parser';
import type {
  RemoteControlPluginCatalog,
  RemoteControlPluginCatalogMemberInventory,
  RemoteControlPluginCatalogMemberSummary,
  RemoteControlPluginCatalogMcpServer,
  RemoteControlPluginCatalogPlugin,
  RemoteControlPluginCatalogSkill,
  RemoteControlPluginCatalogUnifiedEntry,
} from '@canopy/protocol/remote-control/shell';
import {
  CANOPY_COMPATIBILITY_VERSION,
  isPluginMemberInventory,
  type PluginMemberInventory,
} from '@canopy/plugin-interop';
import { prisma } from '@/lib/prisma';
import {
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import {
  buildCloudWorkspaceCustomSkillVisibilityWhere,
  buildCustomSkillVisibilityWhere,
} from '@/lib/shared-resources/shared-resource-auth';
import { curatedPluginCatalogWhere } from '@/lib/curated-plugins/catalog-service';
import { listActiveCuratedServers } from '@/lib/curated-mcp/catalog-service';
import { isCuratedPluginCatalogEnabled } from '@/lib/feature-flags/curated-plugins';
import {
  isCuratedPluginProjectionCatalogGenerationCurrent,
  loadCuratedPluginProjectionCatalogSnapshot,
  type CuratedPluginProjectionCatalogSnapshot,
} from '@/lib/curated-plugins/admin/plugin-tree-materialization';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import {
  cloudWorkspaceMarketplaceVisibilityWhere,
  pluginMarketplaceVisibilityWhere,
} from '@/lib/plugin-marketplaces/marketplace-service';
import type { Prisma } from '../../../generated/client';
import { summarizeSkillAudit } from '@/lib/plugin-marketplaces/skill-audit';
import { parseHarnessCompatibility } from '@canopy/protocol/plugins';
import {
  catalogPluginCompatibilityEvidence,
  catalogSkillCompatibilityEvidence,
  refreshCatalogHarnessCompatibility,
} from './catalog-harness-compatibility';

/**
 * Cloud capability catalog (REG-2782): the server-side counterpart of the
 * desktop `portal.chat.list_plugin_catalog` inventory. It reuses the
 * {@link RemoteControlPluginCatalog} wire shape exactly so the existing web picker
 * can consume cloud rows without a parallel component path, and so the
 * `sourceId`/`skillName`, `marketplaceId`/`pluginName`, and
 * `serverId`/`configId` selection keys flow verbatim into
 * `RemoteControlChatTabPluginSelections` and, from there, into the capability bundle
 * producer.
 */

/**
 * Wire version of the capability catalog response. Bump only on breaking
 * shape changes; additive optional fields do not require a bump.
 */
export const CAPABILITY_CATALOG_API_VERSION = 1;

/**
 * `sourceId` for skills backed by `CustomSkill` rows (user/team/org shared
 * skills). The paired `skillName` is the skill's `externalId` UUID — stable
 * across renames, unlike the display name.
 */
export { CLOUD_CUSTOM_SKILL_SOURCE_ID };

/**
 * `sourceId` for skills backed by `CuratedSkill` rows. The paired `skillName`
 * is the curated skill's stable `key`.
 */
export { CLOUD_CURATED_SKILL_SOURCE_ID };

// Browser-safe so client launchers (CAN-4359) name the same runtime ids.
export { CLOUD_CURATED_MCP_CONFIG_ID, CLOUD_CURATED_PLUGIN_MARKETPLACE_ID };

/**
 * The selection refs of the curated MCP servers a curated plugin links
 * (`CuratedPluginMcpServer`, in link order): the servers the plugin brings
 * to a chat, resolved like direct selections under the one curated config.
 */
export function curatedPluginMcpServerRefs(
  serverKeys: readonly string[],
): { serverId: string; configId: string }[] {
  return serverKeys.map((serverId) => ({
    serverId,
    configId: CLOUD_CURATED_MCP_CONFIG_ID,
  }));
}

/**
 * Description suffix for curated MCP servers whose `oauthHints` or
 * `requiredConfigFields` indicate an account connection is required. The
 * flag-off and guest catalogs annotate those servers, which the bundle
 * producer then skips with a warning. With account connections on, the
 * per-user projection shows the plain description and the server's
 * connection state instead; a connected server is bundled through the web
 * MCP proxy (REG-3037).
 */
export const CAPABILITY_CATALOG_AUTH_REQUIRED_SUFFIX =
  ' (needs an account connection)';

/** Source label for USER-owned custom skills. */
const MY_SKILLS_SOURCE_LABEL = 'My skills';
/** Fallback source labels when the owning team/org row carries no name. */
const TEAM_SKILLS_SOURCE_LABEL = 'Team skills';
const ORGANIZATION_SKILLS_SOURCE_LABEL = 'Organization skills';
/** Source label for curated skills and marketplace label for curated plugins. */
const CURATED_SOURCE_LABEL = 'Curated';
/** Stable unified-source label shared by every account-scoped custom skill. */
const CUSTOM_SOURCE_LABEL = 'Custom skills';
const MARKETPLACE_CLOUD_UNAVAILABLE_SUFFIX =
  ' (not yet available in cloud sessions)';
const MARKETPLACE_UNSUPPORTED_CONTENT_SUFFIX =
  ' (no supported skills, commands, or agents for cloud sessions)';

export function marketplaceCatalogSourceId(externalId: string): string {
  return `marketplace:${externalId}`;
}

/** Response wrapper served by `[brandNamespace]/capabilities/catalog`. */
export interface CapabilityCatalogResponse {
  version: number;
  marketplacesEnabled: boolean;
  catalog: RemoteControlPluginCatalog;
}

const EMPTY_SKILL_CONTENT_HASH = hashRawSkill('');

const CUSTOM_SKILL_CATALOG_SELECT = {
  externalId: true,
  name: true,
  description: true,
  ownerType: true,
  ownerOrganizationTeam: { select: { name: true } },
  ownerOrganization: { select: { name: true } },
  updatedAt: true,
  contentHash: true,
} satisfies Prisma.CustomSkillSelect;

type CustomSkillCatalogRow = Prisma.CustomSkillGetPayload<{
  select: typeof CUSTOM_SKILL_CATALOG_SELECT;
}>;

function customSkillSourceLabel(row: CustomSkillCatalogRow): string {
  if (row.ownerType === 'TEAM') {
    return row.ownerOrganizationTeam?.name ?? TEAM_SKILLS_SOURCE_LABEL;
  }
  if (row.ownerType === 'ORGANIZATION') {
    return row.ownerOrganization?.name ?? ORGANIZATION_SKILLS_SOURCE_LABEL;
  }
  return MY_SKILLS_SOURCE_LABEL;
}

function toCustomSkillCatalogRow(
  row: CustomSkillCatalogRow,
  harnessCompatibility?: RemoteControlPluginCatalogSkill['harnessCompatibility'],
): RemoteControlPluginCatalogSkill {
  return {
    ...(harnessCompatibility ? { harnessCompatibility } : {}),
    sourceId: CLOUD_CUSTOM_SKILL_SOURCE_ID,
    skillName: row.externalId,
    name: row.name,
    description: row.description,
    source: customSkillSourceLabel(row),
    builtIn: false,
  };
}

function emptyMemberSummary(): RemoteControlPluginCatalogMemberSummary {
  return {
    skills: 0,
    commands: 0,
    agents: 0,
    apps: 0,
    hooks: 0,
    mcpServers: 0,
    lspServers: 0,
  };
}

function skillUnifiedEntry(
  skill: RemoteControlPluginCatalogSkill,
  lastUpdated: string,
): RemoteControlPluginCatalogUnifiedEntry {
  return {
    harnessCompatibility: parseHarnessCompatibility(skill.harnessCompatibility),
    id: `skill:${skill.sourceId}/${skill.skillName}`,
    kind: 'skill',
    origin:
      skill.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID ? 'curated' : 'custom',
    state: 'available',
    name: skill.name,
    description: skill.description,
    source: {
      id: skill.sourceId,
      label:
        skill.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID
          ? CURATED_SOURCE_LABEL
          : CUSTOM_SOURCE_LABEL,
    },
    providerSupport: { claude: true, codex: true },
    cloudCapabilities: {
      hasSkills: true,
      hasCommands: false,
      hasAgents: false,
      mcpOnly: false,
      hooksStripped: false,
    },
    lastUpdated,
    memberSummary: { ...emptyMemberSummary(), skills: 1 },
    selectionRef: {
      type: 'skill',
      sourceId: skill.sourceId,
      skillName: skill.skillName,
    },
  };
}

/** The owning cloud workspace a catalog read is scoped to (CAN-3458). */
export interface CapabilityCatalogWorkspaceScope {
  /** Internal owner organization id; null = Personal. */
  readonly ownerOrganizationId: number | null;
  readonly ownerUserId?: number | null;
}

async function listVisibleCustomSkills(
  user: CurrentCanopyApiUser,
  scope: CapabilityCatalogWorkspaceScope | undefined,
): Promise<{
  skills: RemoteControlPluginCatalogSkill[];
  entries: RemoteControlPluginCatalogUnifiedEntry[];
}> {
  const rows = await prisma.customSkill.findMany({
    where:
      scope === undefined
        ? buildCustomSkillVisibilityWhere(user)
        : buildCloudWorkspaceCustomSkillVisibilityWhere(
            user,
            scope.ownerOrganizationId,
            scope.ownerUserId ?? null,
          ),
    select: CUSTOM_SKILL_CATALOG_SELECT,
    orderBy: [{ name: 'asc' }, { externalId: 'asc' }],
  });
  const compatibility = new Map(
    rows.map((row) => [
      row.externalId,
      refreshCatalogHarnessCompatibility(
        `custom-skill:${row.externalId}`,
        row.contentHash,
        // The stored content hash is the SHA-256 of the whole document, so
        // emptiness is exact without loading the body on each catalog read.
        {
          kind: 'skill',
          complete: true,
          hasContent: row.contentHash !== EMPTY_SKILL_CONTENT_HASH,
        },
      ),
    ]),
  );
  const skills = rows.map((row) =>
    toCustomSkillCatalogRow(row, compatibility.get(row.externalId)),
  );
  return {
    skills,
    entries: skills.map((skill, index) =>
      skillUnifiedEntry(skill, rows[index]?.updatedAt.toISOString() ?? ''),
    ),
  };
}

/**
 * Curated skills reachable for a brand: active skills linked to at least one
 * brand-visible curated plugin. Curated skills have no brand link of their
 * own — plugin membership is what scopes them to a brand, mirroring how the
 * desktop only ever sees curated skills through the plugin catalog.
 */
async function listBrandCuratedSkills(
  brandExternalId: string,
): Promise<RemoteControlPluginCatalogSkill[]> {
  const rows = await prisma.curatedSkill.findMany({
    where: {
      active: true,
      plugins: {
        some: { curatedPlugin: curatedPluginCatalogWhere(brandExternalId) },
      },
    },
    select: {
      key: true,
      name: true,
      shortDescription: true,
      contentHash: true,
      // Compatibility reads only the skill definition.
      files: {
        where: { path: 'SKILL.md' },
        select: {
          path: true,
          size: true,
          referenceFile: { select: { size: true } },
        },
      },
    },
    orderBy: { key: 'asc' },
  });
  const compatibility = new Map(
    rows.map((row) => [
      row.key,
      refreshCatalogHarnessCompatibility(
        `curated-skill:${brandExternalId}:${row.key}`,
        row.contentHash,
        catalogSkillCompatibilityEvidence(row),
      ),
    ]),
  );
  const skills: RemoteControlPluginCatalogSkill[] = rows.map((row) => ({
    harnessCompatibility: compatibility.get(row.key),
    sourceId: CLOUD_CURATED_SKILL_SOURCE_ID,
    skillName: row.key,
    name: row.name,
    description: row.shortDescription,
    source: CURATED_SOURCE_LABEL,
    builtIn: false,
  }));
  return skills;
}

const CURATED_PLUGIN_ARTIFACT_SELECT = {
  key: true,
  catalogProjection: true,
  memberInventory: true,
  capabilityMaterializerVersion: true,
  capabilityProjectionCatalogHash: true,
} satisfies Prisma.CuratedPluginSelect;

type CuratedPluginArtifactRow = Prisma.CuratedPluginGetPayload<{
  select: typeof CURATED_PLUGIN_ARTIFACT_SELECT;
}>;

function catalogMemberInventory(
  inventory: PluginMemberInventory,
  projection: CapabilityCatalogProjection,
): RemoteControlPluginCatalogMemberInventory {
  return {
    skills: inventory.skills.map((member) => ({ ...member })),
    commands: inventory.commands.map((member) => {
      const codexName = Object.hasOwn(projection.commandNames, member.name)
        ? projection.commandNames[member.name]
        : undefined;
      return {
        ...member,
        ...(codexName !== undefined ? { codexName } : {}),
      };
    }),
    agents: inventory.agents.map((member) => {
      const codexName = Object.hasOwn(projection.agentNames, member.name)
        ? projection.agentNames[member.name]
        : undefined;
      return {
        ...member,
        ...(codexName !== undefined ? { codexName } : {}),
      };
    }),
    apps: (inventory.apps ?? []).map((member) => ({ ...member })),
    hooks: inventory.hooks.map((member) => ({ ...member })),
    ...(inventory.mods === undefined
      ? {}
      : { mods: inventory.mods.map((member) => ({ ...member })) }),
    mcpServers: inventory.mcpServers.map((member) => ({ ...member })),
    lspServers: inventory.lspServers.map((member) => ({ ...member })),
  };
}

function memberSummary(
  inventory: RemoteControlPluginCatalogMemberInventory,
): RemoteControlPluginCatalogMemberSummary {
  return {
    skills: inventory.skills.length,
    commands: inventory.commands.length,
    agents: inventory.agents.length,
    apps: (inventory.apps ?? []).length,
    hooks: inventory.hooks.length,
    mcpServers: inventory.mcpServers.length,
    lspServers: inventory.lspServers.length,
  };
}

function mergeLinkedCuratedMcpServers(
  inventory: RemoteControlPluginCatalogMemberInventory,
  linkedServerNames: readonly string[],
): RemoteControlPluginCatalogMemberInventory {
  const existingNames = new Set(
    inventory.mcpServers.map((server) => server.name),
  );
  const mcpServers = [...inventory.mcpServers];
  for (const name of linkedServerNames) {
    if (existingNames.has(name)) continue;
    mcpServers.push({ name, type: 'http' });
    existingNames.add(name);
  }
  return {
    ...inventory,
    mcpServers,
  };
}

async function listBrandCuratedPlugins(
  brandExternalId: string,
  projectionSnapshot: CuratedPluginProjectionCatalogSnapshot | null,
): Promise<{
  plugins: RemoteControlPluginCatalogPlugin[];
  entries: RemoteControlPluginCatalogUnifiedEntry[];
}> {
  const rows = await prisma.curatedPlugin.findMany({
    where: curatedPluginCatalogWhere(brandExternalId),
    select: {
      key: true,
      name: true,
      shortDescription: true,
      contentHash: true,
      updatedAt: true,
      _count: {
        select: { skills: { where: { curatedSkill: { active: true } } } },
      },
      skills: {
        where: { curatedSkill: { active: true } },
        select: {
          curatedSkill: {
            select: {
              files: {
                where: { path: 'SKILL.md' },
                select: {
                  path: true,
                  size: true,
                  referenceFile: { select: { size: true } },
                },
              },
            },
          },
        },
      },
      mcpServers: {
        select: {
          curatedMcpServer: {
            select: {
              key: true,
              url: true,
              transport: true,
              providerConnector: true,
            },
          },
        },
        orderBy: { sortOrder: 'asc' },
      },
    },
    orderBy: [{ popular: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
  });
  const plugins = rows.map((row) => ({
    ...row,
    harnessCompatibility: refreshCatalogHarnessCompatibility(
      `cloud-curated-plugin:${brandExternalId}:${row.key}`,
      row.contentHash,
      catalogPluginCompatibilityEvidence(row),
    ),
    skillCount: row._count.skills,
    mcpServers: row.mcpServers.map((link) => link.curatedMcpServer.key),
    updatedAt: row.updatedAt.toISOString(),
  }));
  const artifactRows =
    projectionSnapshot === null || plugins.length === 0
      ? []
      : await prisma.curatedPlugin.findMany({
          where: { key: { in: plugins.map((plugin) => plugin.key) } },
          select: CURATED_PLUGIN_ARTIFACT_SELECT,
        });
  const legacyKeys = artifactRows
    .filter((row) => !isCapabilityCatalogProjection(row.catalogProjection))
    .map((row) => row.key);
  const legacyRows =
    legacyKeys.length === 0
      ? []
      : await prisma.curatedPlugin.findMany({
          where: { key: { in: legacyKeys } },
          select: {
            key: true,
            claudeTreeManifest: true,
            codexTreeManifest: true,
          },
        });
  // Fence the entire artifact row set after it has been read. If an old or
  // concurrent writer invalidated the catalog between the singleton read and
  // the rows, suppress every derived inventory consistently rather than
  // serving a partial mix of projection generations.
  const projectionGenerationCurrent =
    projectionSnapshot !== null &&
    (await isCuratedPluginProjectionCatalogGenerationCurrent(
      prisma,
      projectionSnapshot.catalogGeneration,
    ));
  const legacyByKey = new Map(legacyRows.map((row) => [row.key, row]));
  const artifactsByKey = new Map(artifactRows.map((row) => [row.key, row]));
  const legacyPlugins: RemoteControlPluginCatalogPlugin[] = plugins.map(
    (plugin) => ({
      harnessCompatibility: plugin.harnessCompatibility,
      marketplaceId: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
      pluginName: plugin.key,
      name: plugin.name,
      description: plugin.shortDescription,
      marketplaceName: CURATED_SOURCE_LABEL,
      claudeSupported: true,
      codexSupported: true,
    }),
  );
  const entries = plugins.map(
    (plugin): RemoteControlPluginCatalogUnifiedEntry => {
      const artifacts: CuratedPluginArtifactRow | undefined =
        artifactsByKey.get(plugin.key);
      const hasCurrentCapabilityArtifacts =
        artifacts !== undefined &&
        projectionGenerationCurrent &&
        projectionSnapshot?.catalogHash !== null &&
        artifacts.capabilityMaterializerVersion ===
          CANOPY_COMPATIBILITY_VERSION &&
        artifacts.capabilityProjectionCatalogHash ===
          projectionSnapshot.catalogHash;
      const legacy = legacyByKey.get(plugin.key);
      const projection = isCapabilityCatalogProjection(
        artifacts?.catalogProjection,
      )
        ? artifacts.catalogProjection
        : buildCapabilityCatalogProjection(
            artifacts?.memberInventory,
            legacy?.claudeTreeManifest,
            legacy?.codexTreeManifest,
          );
      const inventory =
        hasCurrentCapabilityArtifacts &&
        isPluginMemberInventory(artifacts.memberInventory)
          ? mergeLinkedCuratedMcpServers(
              catalogMemberInventory(artifacts.memberInventory, projection),
              plugin.mcpServers,
            )
          : undefined;
      const summary = inventory
        ? memberSummary(inventory)
        : {
            ...emptyMemberSummary(),
            skills: plugin.skillCount,
            mcpServers: plugin.mcpServers.length,
          };
      const hasNonMcpMembers =
        summary.skills > 0 ||
        summary.commands > 0 ||
        summary.agents > 0 ||
        (summary.apps ?? 0) > 0;
      const hasStoredProjection =
        hasCurrentCapabilityArtifacts &&
        artifacts !== undefined &&
        (projection.claude || projection.codex);
      return {
        id: `plugin:${CLOUD_CURATED_PLUGIN_MARKETPLACE_ID}/${plugin.key}`,
        harnessCompatibility: plugin.harnessCompatibility,
        kind: 'plugin',
        origin: 'curated',
        state: 'available',
        name: plugin.name,
        description: plugin.shortDescription,
        source: {
          id: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
          label: CURATED_SOURCE_LABEL,
        },
        providerSupport: hasStoredProjection
          ? {
              claude: projection.claude,
              codex: projection.codex,
            }
          : { claude: true, codex: true },
        cloudCapabilities: {
          hasSkills: summary.skills > 0,
          hasCommands: summary.commands > 0,
          hasAgents: summary.agents > 0,
          mcpOnly: summary.mcpServers > 0 && !hasNonMcpMembers,
          hooksStripped: summary.hooks > 0,
        },
        lastUpdated: plugin.updatedAt,
        memberSummary: summary,
        ...(inventory ? { memberInventory: inventory } : {}),
        // Always present, whatever the artifacts: the servers are what sign-in
        // and the chat's MCP Servers card read, not the member inventory.
        mcpServerRefs: curatedPluginMcpServerRefs(plugin.mcpServers),
        selectionRef: {
          type: 'marketplace-plugin',
          marketplaceId: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
          pluginName: plugin.key,
        },
      };
    },
  );
  return { plugins: legacyPlugins, entries };
}

const MARKETPLACE_CATALOG_SELECT = {
  externalId: true,
  displayName: true,
  plugins: {
    select: {
      pluginKey: true,
      name: true,
      description: true,
      contentHash: true,
      harnessCompatibility: true,
      capabilityMaterializerVersion: true,
      memberInventory: true,
      catalogProjection: true,
      hasSkills: true,
      hasCommands: true,
      hasAgents: true,
      mcpOnly: true,
      hooksStripped: true,
      syncError: true,
      sourceUrl: true,
      license: true,
      skillAudit: true,
      updatedAt: true,
    },
    orderBy: { pluginKey: 'asc' },
  },
} satisfies Prisma.PluginMarketplaceSelect;

async function listMarketplacePlugins(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  scope: CapabilityCatalogWorkspaceScope | undefined,
): Promise<{
  plugins: RemoteControlPluginCatalogPlugin[];
  entries: RemoteControlPluginCatalogUnifiedEntry[];
}> {
  const marketplaces = await prisma.pluginMarketplace.findMany({
    where: {
      AND: [
        scope === undefined
          ? pluginMarketplaceVisibilityWhere(user, brandExternalId)
          : cloudWorkspaceMarketplaceVisibilityWhere(
              user,
              brandExternalId,
              scope.ownerOrganizationId,
              scope.ownerUserId ?? null,
            ),
        // ERROR may describe a failed refresh while the last confirmed
        // snapshot remains intact. Only marketplaces with no promoted
        // revision (initial sync not yet successful) stay out of the catalog.
        { pinnedRevision: { not: null } },
      ],
    },
    select: MARKETPLACE_CATALOG_SELECT,
    orderBy: [{ displayName: 'asc' }, { externalId: 'asc' }],
  });
  const legacyRefs = marketplaces.flatMap((marketplace) =>
    marketplace.plugins
      .filter(
        (plugin) => !isCapabilityCatalogProjection(plugin.catalogProjection),
      )
      .map((plugin) => ({
        marketplace: { externalId: marketplace.externalId },
        pluginKey: plugin.pluginKey,
      })),
  );
  const legacyRows =
    legacyRefs.length === 0
      ? []
      : await prisma.marketplacePlugin.findMany({
          where: { OR: legacyRefs },
          select: {
            marketplace: { select: { externalId: true } },
            pluginKey: true,
            claudeTreeManifest: true,
            codexProjectionManifest: true,
          },
        });
  const legacyByKey = new Map(
    legacyRows.map((row) => [
      `${row.marketplace.externalId}/${row.pluginKey}`,
      row,
    ]),
  );
  const plugins: RemoteControlPluginCatalogPlugin[] = [];
  const entries: RemoteControlPluginCatalogUnifiedEntry[] = [];
  for (const marketplace of marketplaces) {
    const sourceId = marketplaceCatalogSourceId(marketplace.externalId);
    for (const plugin of marketplace.plugins) {
      const hasCurrentCapabilityArtifacts =
        plugin.capabilityMaterializerVersion === CANOPY_COMPATIBILITY_VERSION;
      const legacy = legacyByKey.get(
        `${marketplace.externalId}/${plugin.pluginKey}`,
      );
      const projection = isCapabilityCatalogProjection(plugin.catalogProjection)
        ? plugin.catalogProjection
        : buildCapabilityCatalogProjection(
            plugin.memberInventory,
            legacy?.claudeTreeManifest,
            legacy?.codexProjectionManifest,
          );
      const inventory =
        hasCurrentCapabilityArtifacts &&
        isPluginMemberInventory(plugin.memberInventory)
          ? catalogMemberInventory(plugin.memberInventory, projection)
          : undefined;
      const summary = inventory
        ? memberSummary(inventory)
        : emptyMemberSummary();
      const hasRetainedExecutable =
        plugin.hasSkills || plugin.hasCommands || plugin.hasAgents;
      const unsupportedContent =
        plugin.syncError === null && !plugin.mcpOnly && !hasRetainedExecutable;
      const unavailable =
        plugin.syncError !== null ||
        !hasCurrentCapabilityArtifacts ||
        plugin.mcpOnly ||
        !hasRetainedExecutable;
      const description = unsupportedContent
        ? `${plugin.description}${MARKETPLACE_UNSUPPORTED_CONTENT_SUFFIX}`
        : unavailable
          ? `${plugin.description}${MARKETPLACE_CLOUD_UNAVAILABLE_SUFFIX}`
          : plugin.description;
      const securityAudit = summarizeSkillAudit(plugin.skillAudit);
      const provenance = {
        harnessCompatibility: parseHarnessCompatibility(
          plugin.harnessCompatibility,
        ),
        ...(plugin.sourceUrl === null ? {} : { sourceUrl: plugin.sourceUrl }),
        ...(plugin.license === null ? {} : { license: plugin.license }),
        ...(securityAudit === null ? {} : { securityAudit }),
      };
      plugins.push({
        marketplaceId: sourceId,
        pluginName: plugin.pluginKey,
        name: plugin.name,
        description,
        marketplaceName: marketplace.displayName,
        claudeSupported:
          plugin.syncError === null &&
          hasCurrentCapabilityArtifacts &&
          projection.claude,
        codexSupported:
          plugin.syncError === null &&
          hasCurrentCapabilityArtifacts &&
          projection.codex,
        ...provenance,
      });
      entries.push({
        id: `plugin:${sourceId}/${plugin.pluginKey}`,
        kind: 'plugin',
        origin: 'marketplace',
        state: unavailable ? 'needs-auth' : 'available',
        name: plugin.name,
        description,
        source: { id: sourceId, label: marketplace.displayName },
        ...provenance,
        providerSupport: {
          claude:
            plugin.syncError === null &&
            hasCurrentCapabilityArtifacts &&
            projection.claude,
          codex:
            plugin.syncError === null &&
            hasCurrentCapabilityArtifacts &&
            projection.codex,
        },
        cloudCapabilities: {
          hasSkills: plugin.hasSkills,
          hasCommands: plugin.hasCommands,
          hasAgents: plugin.hasAgents,
          mcpOnly: plugin.mcpOnly,
          hooksStripped: plugin.hooksStripped,
        },
        lastUpdated: plugin.updatedAt.toISOString(),
        memberSummary: summary,
        ...(inventory === undefined ? {} : { memberInventory: inventory }),
        ...(plugin.syncError === null
          ? {}
          : { syncError: plugin.syncError.slice(0, 300) }),
        selectionRef: {
          type: 'marketplace-plugin',
          marketplaceId: sourceId,
          pluginName: plugin.pluginKey,
        },
      });
    }
  }
  return { plugins, entries };
}

/**
 * Shared with the bundle producer so the catalog annotation and the producer
 * skip-with-warning rule can never drift apart.
 */
export const curatedMcpServerRequiresConnection = curatedMcpRequiresConnection;

const DESKTOP_ONLY_STATE: Pick<
  RemoteControlMcpConnectionMetadata,
  'connectionState'
> = { connectionState: 'desktop_only' };

async function listBrandCuratedMcpServers(
  brandExternalId: string,
  options: { popularOnly: boolean },
): Promise<{
  definitions: CuratedMcpServerEntry[];
  servers: RemoteControlPluginCatalogMcpServer[];
  entries: RemoteControlPluginCatalogUnifiedEntry[];
}> {
  const servers = await listActiveCuratedServers(brandExternalId, {
    popularOnly: options.popularOnly,
  });
  const legacyServers: RemoteControlPluginCatalogMcpServer[] = servers.map(
    (server) => ({
      serverId: server.key,
      harnessCompatibility: parseHarnessCompatibility(
        server.harnessCompatibility,
      ),
      configId: CLOUD_CURATED_MCP_CONFIG_ID,
      serverName: server.name,
      configName: CLOUD_CURATED_MCP_CONFIG_ID,
      description: curatedMcpServerRequiresConnection(server)
        ? `${server.shortDescription}${CAPABILITY_CATALOG_AUTH_REQUIRED_SUFFIX}`
        : server.shortDescription,
      transport: 'http',
      ...(server.urlOptions ? { urlOptions: server.urlOptions } : {}),
      // Brand-wide, so it holds for guests and with account connections off
      // too; the per-user projection below keeps it (REG-3035).
      ...(curatedMcpDesktopOnly(server) ? DESKTOP_ONLY_STATE : {}),
    }),
  );
  const entries: RemoteControlPluginCatalogUnifiedEntry[] = legacyServers.map(
    (server, index): RemoteControlPluginCatalogUnifiedEntry => ({
      id: `app:${server.serverId}/${server.configId}`,
      harnessCompatibility: parseHarnessCompatibility(
        server.harnessCompatibility,
      ),
      kind: 'app',
      origin: 'curated',
      state: 'available',
      name: server.serverName,
      description: server.description,
      source: {
        id: CLOUD_CURATED_SKILL_SOURCE_ID,
        label: CURATED_SOURCE_LABEL,
      },
      providerSupport: { claude: true, codex: true },
      cloudCapabilities: {
        hasSkills: false,
        hasCommands: false,
        hasAgents: false,
        mcpOnly: true,
        hooksStripped: false,
      },
      lastUpdated: servers[index]?.updatedAt ?? '',
      memberSummary: { ...emptyMemberSummary(), mcpServers: 1 },
      memberInventory: {
        skills: [],
        commands: [],
        agents: [],
        hooks: [],
        mods: [],
        mcpServers: [{ name: server.serverName, type: server.transport }],
        lspServers: [],
      },
      selectionRef: {
        type: 'mcp-server',
        serverId: server.serverId,
        configId: server.configId,
      },
      ...(server.connectionState === undefined
        ? {}
        : { connectionState: server.connectionState }),
    }),
  );
  return { definitions: servers, servers: legacyServers, entries };
}

interface CuratedCatalogSnapshot {
  skills: RemoteControlPluginCatalogSkill[];
  plugins: Awaited<ReturnType<typeof listBrandCuratedPlugins>>;
  mcp: Awaited<ReturnType<typeof listBrandCuratedMcpServers>>;
}

const curatedSnapshots = new Map<
  string,
  { value: CuratedCatalogSnapshot; expiresAt: number }
>();
const curatedRequests = new Map<string, Promise<CuratedCatalogSnapshot>>();

function loadCuratedCatalog(
  brandExternalId: string,
  enabled: boolean,
  popularOnly: boolean,
  projection: CuratedPluginProjectionCatalogSnapshot | null,
): Promise<CuratedCatalogSnapshot> {
  const key = JSON.stringify([
    brandExternalId,
    projection?.catalogGeneration.toString() ?? null,
    projection?.catalogHash ?? null,
    enabled,
    popularOnly,
  ]);
  const now = Date.now();
  for (const [snapshotKey, snapshot] of curatedSnapshots) {
    if (snapshot.expiresAt <= now) curatedSnapshots.delete(snapshotKey);
  }
  const snapshot = curatedSnapshots.get(key);
  if (snapshot) return Promise.resolve(snapshot.value);
  const existing = curatedRequests.get(key);
  if (existing) return existing;
  const pending = Promise.all([
    enabled ? listBrandCuratedSkills(brandExternalId) : Promise.resolve([]),
    enabled
      ? listBrandCuratedPlugins(brandExternalId, projection)
      : Promise.resolve({ plugins: [], entries: [] }),
    listBrandCuratedMcpServers(brandExternalId, { popularOnly }),
  ]).then(([skills, plugins, mcp]) => {
    const value = { skills, plugins, mcp };
    curatedSnapshots.set(key, { value, expiresAt: Date.now() + 30_000 });
    return value;
  });
  curatedRequests.set(key, pending);
  const clear = (): void => {
    if (curatedRequests.get(key) === pending) curatedRequests.delete(key);
  };
  void pending.then(clear, clear);
  return pending;
}

/**
 * Drop this process's curated catalog snapshots after a curated catalog write,
 * so a server, skill, or plugin an admin removed stops being offered at once
 * here; other processes catch up within the snapshot window.
 */
export function invalidateCuratedCapabilityCatalog(): void {
  curatedSnapshots.clear();
  curatedRequests.clear();
}

/**
 * Builds the cloud capability catalog for one authenticated API user and
 * resolved brand.
 *
 * Tiering: guest keys (`apiKeySource === 'GUEST'`) get curated defaults only —
 * curated skills, popular curated MCP servers, and (flag permitting) curated
 * plugins — never account-scoped custom skills. Full accounts additionally
 * get every custom skill their `buildCustomSkillVisibilityWhere` visibility
 * allows (own, team, org).
 *
 * Curated plugins AND curated skills sit behind
 * {@link isCuratedPluginCatalogEnabled}: curated skills only exist as members
 * of curated plugins, so with the catalog flag off both lists are empty —
 * matching the existing `plugins/curated` route behavior of serving a
 * verified-empty catalog.
 *
 * Plugin members remain in `skills` for direct selections and slash commands;
 * `entries` lists standalone custom skills and whole plugins for discovery.
 *
 * `collections` is intentionally `[]` for now: cloud `SkillCollection` rows
 * exist, but the bundle producer cannot resolve collection selections yet, so
 * advertising them here would offer selections that silently do nothing.
 *
 * `scope` (CAN-3458) narrows custom skills and marketplaces to one cloud
 * workspace's owner lanes — the same lanes its chats' bundles resolve in — so
 * the picker never offers content the bundle would drop. Cloud workspace
 * surfaces (composer, activity rail, onboarding) always pass it. Omitted keeps
 * the all-organizations union for non-workspace callers: the v1 desktop
 * catalog, workspace-template ref resolution, and reads with no owned
 * workspace (shared-with-me rows).
 */
export async function buildCapabilityCatalog(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  scope?: CapabilityCatalogWorkspaceScope,
): Promise<CapabilityCatalogResponse> {
  const isGuest = isGuestPrincipal(user);
  const curatedCatalogEnabled = await isCuratedPluginCatalogEnabled();
  const marketplaceCatalogEnabled = await isCloudPluginMarketplacesEnabled();

  const projection = curatedCatalogEnabled
    ? loadCuratedPluginProjectionCatalogSnapshot(prisma)
    : Promise.resolve(null);
  const [custom, curatedCatalog, marketplaceCatalog] = await Promise.all([
    isGuest
      ? Promise.resolve({ skills: [], entries: [] })
      : listVisibleCustomSkills(user, scope),
    projection.then((snapshot) =>
      loadCuratedCatalog(
        brandExternalId,
        curatedCatalogEnabled,
        isGuest,
        snapshot,
      ),
    ),
    marketplaceCatalogEnabled
      ? listMarketplacePlugins(user, brandExternalId, scope)
      : Promise.resolve({ plugins: [], entries: [] }),
  ]);
  const {
    skills: curated,
    plugins: pluginCatalog,
    mcp: cachedMcpCatalog,
  } = curatedCatalog;

  // Account state must never enter the brand-wide curated cache.
  let mcpCatalog = cachedMcpCatalog;
  if (!isGuest && (await isMcpAccountConnectionsEnabled(user))) {
    const connections = await listConnections(user);
    const metadata = (
      serverKey: string,
      configId: string,
      definition?: CuratedMcpServerEntry,
    ): RemoteControlMcpConnectionMetadata => {
      // A desktop's own server names exactly one row. A curated row reaches
      // the person's default account when they have none under its own
      // config id (CAN-6226), as the bundle does.
      const connection = isDesktopServerKey(serverKey)
        ? connections.find(
            (row) =>
              row.kind === 'DESKTOP' &&
              row.serverKey === serverKey &&
              row.configId === configId,
          )
        : resolveAccountMcpRef(
            connections.filter((row) => row.kind !== 'DESKTOP'),
            { serverId: serverKey, configId },
          );
      const desktopOnly =
        definition !== undefined && curatedMcpDesktopOnly(definition);
      return {
        connectionState: desktopOnly
          ? 'desktop_only'
          : connection?.status === 'CONNECTED'
            ? 'connected'
            : connection?.status === 'REAUTH_REQUIRED'
              ? 'reauth_required'
              : 'not_connected',
        connectionRequiresAuth: definition
          ? curatedMcpServerRequiresConnection(definition)
          : connection?.authMode !== 'NONE',
        ...(connection
          ? {
              connectionId: connection.id,
              authMode: connection.authMode,
              upstreamHost: connection.upstreamHost,
              connectionEnabled: connection.enabled,
              accountIsDefault: connection.isDefault,
              connectionKind: connection.kind,
              enabledTools: Array.isArray(connection.enabledTools)
                ? connection.enabledTools.filter(
                    (tool): tool is string => typeof tool === 'string',
                  )
                : null,
            }
          : {}),
      };
    };
    const servers = cachedMcpCatalog.servers.map((server, index) => ({
      ...server,
      description: cachedMcpCatalog.definitions[index].shortDescription,
      ...metadata(
        server.serverId,
        server.configId,
        cachedMcpCatalog.definitions[index],
      ),
    }));
    const entries = cachedMcpCatalog.entries.map((entry, index) => ({
      ...entry,
      description: servers[index].description,
      ...metadata(
        servers[index].serverId,
        servers[index].configId,
        cachedMcpCatalog.definitions[index],
      ),
    }));
    // Several accounts of one curated connector (CAN-6226): one row per
    // account, named by the account (see planCatalogAccountRows).
    const accountRows = planCatalogAccountRows(
      servers.map((server, index) => ({
        serverId: server.serverId,
        configId: server.configId,
        entryName: cachedMcpCatalog.entries[index].name,
      })),
      connections,
    );
    const baseEntries = [...entries];
    const baseServers = [...servers];
    for (const rename of accountRows.renames) {
      servers[rename.index] = {
        ...servers[rename.index],
        configName: rename.configName,
      };
      entries[rename.index] = {
        ...entries[rename.index],
        name: rename.entryName,
      };
    }
    for (const row of accountRows.added) {
      const base = baseServers[row.index];
      const info = metadata(
        base.serverId,
        row.configId,
        cachedMcpCatalog.definitions[row.index],
      );
      servers.push({
        ...base,
        configId: row.configId,
        configName: row.configName,
        ...info,
      });
      entries.push({
        ...baseEntries[row.index],
        id: `app:${base.serverId}/${row.configId}`,
        name: row.entryName,
        selectionRef: {
          type: 'mcp-server',
          serverId: base.serverId,
          configId: row.configId,
        },
        ...info,
      });
    }
    // A desktop's own servers (CAN-6176 reach-back) list beside custom
    // ones, available only while that desktop says it can serve them.
    const desktopServing = connections.some((row) => row.kind === 'DESKTOP')
      ? await desktopServingByConnection(user.id)
      : new Map<string, DesktopServing>();
    for (const connection of connections.filter(
      (row) => row.kind === 'CUSTOM' || row.kind === 'DESKTOP',
    )) {
      // A desktop that reports serving state (CAN-6659) fails closed: its
      // server is usable in a cloud chat only once its current connection
      // reported it ready. An older desktop's is usable while it's online.
      const info = {
        ...metadata(connection.serverKey, connection.configId),
        ...(connection.kind === 'DESKTOP'
          ? desktopCatalogState(desktopServing.get(connection.id))
          : {}),
      };
      servers.push({
        serverId: connection.serverKey,
        configId: connection.configId,
        serverName: connection.displayName,
        configName: connection.configId,
        description: '',
        transport: 'http',
        ...info,
      });
      entries.push({
        id: `app:${connection.serverKey}/${connection.configId}`,
        kind: 'app',
        origin: 'custom',
        state: 'available',
        name: connection.displayName,
        description: '',
        source: { id: 'account-mcp', label: 'My connections' },
        providerSupport: { claude: true, codex: true },
        cloudCapabilities: {
          hasSkills: false,
          hasCommands: false,
          hasAgents: false,
          mcpOnly: true,
          hooksStripped: false,
        },
        lastUpdated: '',
        memberSummary: { ...emptyMemberSummary(), mcpServers: 1 },
        memberInventory: {
          skills: [],
          commands: [],
          agents: [],
          hooks: [],
          mods: [],
          mcpServers: [{ name: connection.displayName, type: 'http' }],
          lspServers: [],
        },
        selectionRef: {
          type: 'mcp-server',
          serverId: connection.serverKey,
          configId: connection.configId,
        },
        ...info,
      });
    }
    mcpCatalog = { ...cachedMcpCatalog, servers, entries };
  }

  return {
    version: CAPABILITY_CATALOG_API_VERSION,
    marketplacesEnabled: marketplaceCatalogEnabled,
    catalog: {
      collections: [],
      skills: [...custom.skills, ...curated],
      plugins: [...pluginCatalog.plugins, ...marketplaceCatalog.plugins],
      mcpServers: mcpCatalog.servers,
      entries: [
        ...custom.entries,
        ...pluginCatalog.entries,
        ...marketplaceCatalog.entries,
        ...mcpCatalog.entries,
      ],
    },
  };
}
