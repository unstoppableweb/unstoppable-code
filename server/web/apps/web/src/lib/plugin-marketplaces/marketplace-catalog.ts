import 'server-only';
import { cache } from 'react';
import {
  CANOPY_COMPATIBILITY_VERSION,
  isPluginMemberInventory,
} from '@canopy/plugin-interop';
import {
  isCapabilityBundleFileTreeEntry,
  type CapabilityBundleFileTreeEntry,
} from '@canopy/protocol';
import { isSafePipelinePackagePath } from '@canopy/protocol/pipelines';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  CORE_CAPABILITY_BLOB_MAX_BYTES,
  CURATED_PLUGIN_TREE_MAX_FILES,
  CURATED_PLUGIN_MAX_MATERIALIZED_BYTES,
} from '@/lib/curated-plugins/admin/plugin-tree-materialization';

import {
  PUBLIC_SYSTEM_IDS,
  isPublicCatalogPluginKey,
} from './public-system-ids';
import {
  boundedDisplayText,
  boundedUtf8Text,
  publicHttpsUrl,
  safeComponentPath,
  logoContentType,
  LISTING_README_MAX_BYTES,
  PLUGIN_LOGO_MAX_BYTES,
} from './listing-metadata';
import { isCapabilityCatalogProjection } from '@/lib/capabilities/capability-catalog-projection';
import type {
  PluginDetails,
  PluginMcpServerInfo,
} from '@canopy/protocol/plugins';
import { parseHarnessCompatibility } from '@canopy/protocol/plugins';

const PUBLIC_SELECT = {
  systemKey: true,
  displayName: true,
  pinnedRevision: true,
  plugins: {
    where: {
      syncError: null,
      contentHash: { not: null },
      capabilityMaterializerVersion: CANOPY_COMPATIBILITY_VERSION,
    },
    orderBy: { pluginKey: 'asc' },
    select: {
      pluginKey: true,
      name: true,
      description: true,
      tryNowPrompt: true,
      version: true,
      categories: true,
      homepage: true,
      logoUrl: true,
      logoPath: true,
      authorName: true,
      readme: true,
      readmeTruncated: true,
      catalogProjection: true,
      harnessCompatibility: true,
      contentHash: true,
      sourceUrl: true,
      license: true,
      memberInventory: true,
      claudeTreeManifest: true,
      codexProjectionManifest: true,
      updatedAt: true,
    },
  },
} satisfies Prisma.PluginMarketplaceSelect;

type PublicRow = Prisma.PluginMarketplaceGetPayload<{
  select: typeof PUBLIC_SELECT;
}>;

export type {
  SystemMarketplacePlugin,
  SystemMarketplaceCatalog,
} from './public-catalog-model';
import type {
  SystemMarketplacePlugin,
  SystemMarketplaceCatalog,
} from './public-catalog-model';

function publicTree(value: unknown): CapabilityBundleFileTreeEntry[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > CURATED_PLUGIN_TREE_MAX_FILES ||
    !value.every(isCapabilityBundleFileTreeEntry)
  )
    return [];
  if (value.some((entry) => !isSafePipelinePackagePath(entry.path))) return [];
  if (
    value.some((entry) => entry.size > CORE_CAPABILITY_BLOB_MAX_BYTES) ||
    value.reduce((total, entry) => total + entry.size, 0) >
      CURATED_PLUGIN_MAX_MATERIALIZED_BYTES
  )
    return [];
  if (new Set(value.map((entry) => entry.path)).size !== value.length)
    return [];
  return value.map(({ path, sha256, size }) => ({ path, sha256, size }));
}

/** Conservative public MCP policy: omit all arguments (arbitrary credential
 * carriers); only named launchers and credential-free conventional HTTPS
 * endpoint paths are displayable. Env/headers are never projected. */
function publicMcpServer(server: PluginMcpServerInfo): PluginMcpServerInfo {
  const name = boundedDisplayText(server.name, 128) ?? 'MCP server';
  if (server.type === 'command') {
    const command =
      typeof server.command === 'string' &&
      /^(?:npx|uvx|node|python|python3|docker|bun)$/u.test(server.command)
        ? server.command
        : undefined;
    return { name, type: 'command', ...(command ? { command } : {}) };
  }
  const url = publicHttpsUrl(server.url);
  if (url) {
    const parsed = new URL(url);
    if (
      !parsed.search &&
      !parsed.hash &&
      /^(?:\/|\/mcp\/?|\/sse\/?|\/api\/mcp\/?)$/u.test(parsed.pathname)
    )
      return { name, type: 'http', url };
  }
  return { name, type: 'http' };
}

function project(row: PublicRow): SystemMarketplaceCatalog | null {
  const id =
    row.systemKey === null || !Object.hasOwn(PUBLIC_SYSTEM_IDS, row.systemKey)
      ? undefined
      : PUBLIC_SYSTEM_IDS[row.systemKey];
  if (!id || !row.pinnedRevision) return null;
  const plugins = row.plugins.flatMap((plugin): SystemMarketplacePlugin[] => {
    if (
      !isPublicCatalogPluginKey(plugin.pluginKey) ||
      !plugin.contentHash ||
      !/^[a-f0-9]{64}$/.test(plugin.contentHash) ||
      !isPluginMemberInventory(plugin.memberInventory)
    )
      return [];
    const claude = publicTree(plugin.claudeTreeManifest);
    const codex = publicTree(plugin.codexProjectionManifest);
    if (!claude.length && !codex.length) return [];
    const members = plugin.memberInventory;
    const projection = isCapabilityCatalogProjection(plugin.catalogProjection)
      ? plugin.catalogProjection
      : null;
    const providerSupport = {
      claude: claude.length > 0 && (projection?.claude ?? true),
      codex: codex.length > 0 && (projection?.codex ?? true),
    };
    if (!providerSupport.claude && !providerSupport.codex) return [];
    const trees = [
      ...(providerSupport.claude ? claude : []),
      ...(providerSupport.codex ? codex : []),
    ];
    const hasFile = (path: string): boolean =>
      safeComponentPath(path) &&
      path.endsWith('.md') &&
      trees.some((entry) => entry.path === path);
    const skills = members.skills.slice(0, 512).flatMap((member) => {
      // `path` stays the skill directory, as the inventory records it: the
      // shared detail host reads a skill as `<path>/SKILL.md`, and that exact
      // file is what `componentFiles` admits below.
      return hasFile(`${member.path}/SKILL.md`)
        ? [
            {
              name: boundedDisplayText(member.name, 128) ?? '',
              description: boundedDisplayText(member.description, 4096) ?? '',
              path: member.path,
              ...(member.userInvocable === undefined
                ? {}
                : { userInvocable: member.userInvocable }),
            },
          ]
        : [];
    });
    const markdownMembers = (
      items: typeof members.commands,
      names: Readonly<Record<string, string>>,
    ): PluginDetails['commands'] =>
      items.slice(0, 512).flatMap((member) => {
        const path =
          providerSupport.claude && hasFile(member.filePath)
            ? member.filePath
            : providerSupport.codex && Object.hasOwn(names, member.name)
              ? `skills/${names[member.name]}/SKILL.md`
              : member.filePath;
        return hasFile(path)
          ? [
              {
                name: boundedDisplayText(member.name, 128) ?? '',
                description: boundedDisplayText(member.description, 4096) ?? '',
                filePath: path,
              },
            ]
          : [];
      });
    const commands = markdownMembers(
      members.commands,
      projection?.commandNames ?? {},
    );
    const agents = markdownMembers(
      members.agents,
      projection?.agentNames ?? {},
    );
    const componentFiles = new Set([
      ...skills.map((member) => `${member.path}/SKILL.md`),
      ...commands.map((member) => member.filePath),
      ...agents.map((member) => member.filePath),
    ]);
    if (providerSupport.codex) {
      for (const [items, names] of [
        [members.commands, projection?.commandNames ?? {}],
        [members.agents, projection?.agentNames ?? {}],
      ] as const) {
        for (const member of items) {
          if (!Object.hasOwn(names, member.name)) continue;
          const path = `skills/${names[member.name]}/SKILL.md`;
          if (hasFile(path)) componentFiles.add(path);
        }
      }
    }
    const manifestLogo = publicHttpsUrl(plugin.logoUrl);
    const logoEntry =
      typeof plugin.logoPath === 'string'
        ? trees.find((entry) => entry.path === plugin.logoPath)
        : undefined;
    const contentType = logoEntry ? logoContentType(logoEntry.path) : null;
    const logo: NonNullable<SystemMarketplacePlugin['logo']> | null =
      manifestLogo
        ? { type: 'url', url: manifestLogo }
        : logoEntry &&
            contentType &&
            logoEntry.size > 0 &&
            logoEntry.size <= PLUGIN_LOGO_MAX_BYTES
          ? { type: 'asset', ...logoEntry, contentType }
          : null;
    const readme =
      typeof plugin.readme === 'string'
        ? boundedUtf8Text(Buffer.from(plugin.readme), LISTING_README_MAX_BYTES)
        : null;
    const details: PluginDetails = {
      skills,
      commands,
      agents,
      hooks: [],
      ...(members.mods === undefined
        ? {}
        : {
            mods: members.mods.slice(0, 512).map((member) => ({ ...member })),
          }),
      mcpServers: members.mcpServers.slice(0, 512).map(publicMcpServer),
      lspServers: [],
      hasReadme: !!readme?.text.trim(),
    };
    const harnessCompatibility = parseHarnessCompatibility(
      plugin.harnessCompatibility,
    );
    return [
      {
        // Omit, never set undefined: this crosses the marketplace JSON boundary.
        ...(harnessCompatibility === undefined ? {} : { harnessCompatibility }),
        marketplaceId: id,
        pluginKey: plugin.pluginKey,
        name: boundedDisplayText(plugin.name, 128) ?? plugin.pluginKey,
        description: boundedDisplayText(plugin.description, 4096) ?? '',
        ...(plugin.tryNowPrompt != null
          ? { tryNowPrompt: plugin.tryNowPrompt }
          : {}),
        version: boundedDisplayText(plugin.version, 64),
        categories: plugin.categories.slice(0, 32).flatMap((value) => {
          const category = boundedDisplayText(value, 128);
          return category ? [category] : [];
        }),
        contentHash: plugin.contentHash,
        sourceUrl: publicHttpsUrl(plugin.sourceUrl),
        license: boundedDisplayText(plugin.license, 128),
        providerSupport,
        homepage: publicHttpsUrl(plugin.homepage),
        authorName: boundedDisplayText(plugin.authorName, 128),
        logo,
        readme: readme?.text.trim() ? readme.text : null,
        readmeTruncated:
          !!readme?.text.trim() &&
          (plugin.readmeTruncated === true || readme.truncated),
        details,
        componentFiles: [...componentFiles],
        // Do not expose hook commands, MCP config, or arbitrary inventory fields.
        members: {
          skills: details.skills.map(({ name, description }) => ({
            name,
            description,
          })),
          commands: details.commands.map(({ name, description }) => ({
            name,
            description,
          })),
          agents: details.agents.map(({ name, description }) => ({
            name,
            description,
          })),
          mcpServers: details.mcpServers.map(({ name }) => name),
        },
        manifests: { claude, codex },
        updatedAt: plugin.updatedAt.toISOString(),
      },
    ];
  });
  return plugins.length
    ? { id, name: row.displayName, revision: row.pinnedRevision, plugins }
    : null;
}

function publicMarketplaceWhere(
  brandExternalId: string,
): Prisma.PluginMarketplaceWhereInput {
  return {
    ownerType: 'SYSTEM',
    systemKey: { in: Object.keys(PUBLIC_SYSTEM_IDS) },
    pinnedRevision: { not: null },
    syncStatus: 'SYNCED',
    brands: {
      some: {
        brand: { key: brandExternalId },
        OR: [{ active: true }, { active: null }],
      },
    },
  };
}

/**
 * The public marketplace rows, read once per server render: the plugins
 * layout's Related catalog and the Marketplace list both list them
 * (CAN-9812). Outside a React server render `cache` does not memoize.
 */
const publicMarketplaceRows = cache((brandExternalId: string) =>
  prisma.pluginMarketplace.findMany({
    where: publicMarketplaceWhere(brandExternalId),
    select: PUBLIC_SELECT,
    orderBy: { systemKey: 'asc' },
  }),
);

/** Public allowlist: no owner IDs, source configuration, or sync error details. */
export async function listSystemMarketplaceCatalog(
  brandExternalId: string,
): Promise<SystemMarketplaceCatalog[]> {
  if (!(await isCloudPluginMarketplacesEnabled())) return [];
  const rows = await publicMarketplaceRows(brandExternalId);
  return rows.flatMap((row) => {
    const catalog = project(row);
    return catalog ? [catalog] : [];
  });
}

function publicSystemKey(marketplaceId: string): string | undefined {
  return Object.entries(PUBLIC_SYSTEM_IDS).find(
    ([, id]) => id === marketplaceId,
  )?.[0];
}

/** One public marketplace with the directory's projection and eligibility. */
export async function getSystemMarketplaceCatalog(
  brandExternalId: string,
  marketplaceId: string,
): Promise<SystemMarketplaceCatalog | null> {
  const systemKey = publicSystemKey(marketplaceId);
  if (!systemKey) return null;
  if (!(await isCloudPluginMarketplacesEnabled())) return null;
  const rows = await prisma.pluginMarketplace.findMany({
    where: { ...publicMarketplaceWhere(brandExternalId), systemKey },
    select: PUBLIC_SELECT,
    take: 1,
  });
  const catalog = rows[0] ? project(rows[0]) : null;
  return catalog?.id === marketplaceId ? catalog : null;
}

/** Same projection and eligibility for direct URLs and the directory. */
export async function getSystemMarketplacePlugin(
  brandExternalId: string,
  marketplaceId: string,
  pluginKey: string,
): Promise<SystemMarketplacePlugin | null> {
  if (
    !Object.values(PUBLIC_SYSTEM_IDS).includes(marketplaceId) ||
    !isPublicCatalogPluginKey(pluginKey)
  )
    return null;
  if (!(await isCloudPluginMarketplacesEnabled())) return null;
  const systemKey = publicSystemKey(marketplaceId);
  if (!systemKey) return null;
  const rows = await prisma.pluginMarketplace.findMany({
    where: { ...publicMarketplaceWhere(brandExternalId), systemKey },
    select: {
      ...PUBLIC_SELECT,
      plugins: {
        ...PUBLIC_SELECT.plugins,
        where: { ...PUBLIC_SELECT.plugins.where, pluginKey },
        take: 1,
      },
    },
    take: 1,
  });
  const catalog = rows[0] ? project(rows[0]) : null;
  return catalog?.id === marketplaceId
    ? (catalog.plugins.find((plugin) => plugin.pluginKey === pluginKey) ?? null)
    : null;
}
