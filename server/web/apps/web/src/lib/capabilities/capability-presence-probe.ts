import type { CapabilityBundleProvenance } from '@canopy/protocol/capability-bundle';
import { CANOPY_COMPATIBILITY_VERSION } from '@canopy/plugin-interop';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { buildCloudWorkspaceCustomSkillVisibilityWhere } from '@/lib/shared-resources/shared-resource-auth';
import { missingCuratedCatalogKeys } from '@/lib/curated-plugins/catalog-keys-cache';
import { cloudWorkspaceMarketplaceVisibilityWhere } from '@/lib/plugin-marketplaces/marketplace-service';
import { missingCloudUsableCuratedMcpKeys } from '@/lib/curated-mcp/catalog-service';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import type { Prisma } from '../../../generated/client';
import type { CapabilityBundleProducerContext } from './capability-bundle-producer';
import {
  CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
  CLOUD_CURATED_SKILL_SOURCE_ID,
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
} from './capability-catalog-service';

export async function capabilitiesThatLeft(
  provenance: Pick<CapabilityBundleProvenance, 'resolved'>,
  ctx: CapabilityPresenceContext,
  curatedMcpServerKeys: {
    readonly direct: readonly string[];
    readonly proxied: readonly ProxiedCuratedMcpServer[];
  },
): Promise<{
  readonly content: boolean;
  readonly changed: readonly string[];
  readonly directMcpServers: boolean;
  readonly proxiedMcpServers: boolean;
  readonly unverifiable: boolean;
}> {
  const skills = refsOfKind(provenance, 'skill');
  const plugins = refsOfKind(provenance, 'plugin');
  const brand = ctx.brandExternalId;
  if (brand === null) {
    const custom = await customSkillsState(provenance, skills, ctx);
    return {
      content: custom.left,
      changed: custom.changed,
      directMcpServers: false,
      proxiedMcpServers: false,
      unverifiable:
        curatedCatalogKeysOf(skills, plugins).length > 0 ||
        marketplaceRefsOf(skills, plugins).length > 0 ||
        curatedMcpServerKeys.direct.length > 0,
    };
  }
  const brandContext = { ...ctx, brandExternalId: brand };
  const { direct, proxied } = curatedMcpServerKeys;
  const [custom, marketplace, curated, unusable, connectionBrandsLeft] =
    await Promise.all([
      customSkillsState(provenance, skills, brandContext),
      marketplaceRefsLeft(skills, plugins, brandContext),
      curatedCatalogRefsLeft(skills, plugins, brand),
      missingCloudUsableCuratedMcpKeys(brand, [
        ...direct,
        ...proxied.map((server) => server.key),
      ]),
      proxiedLeftForConnectionBrands(proxied, brand),
    ]);
  return {
    content: custom.left || marketplace || curated,
    changed: custom.changed,
    directMcpServers: direct.some((key) => unusable.has(key)),
    proxiedMcpServers:
      connectionBrandsLeft || proxied.some(({ key }) => unusable.has(key)),
    unverifiable: false,
  };
}

export interface ProxiedCuratedMcpServer {
  readonly key: string;
  readonly connectionBrand: string | null;
}

async function proxiedLeftForConnectionBrands(
  proxied: readonly ProxiedCuratedMcpServer[],
  chatBrand: string,
): Promise<boolean> {
  if (proxied.some((server) => server.connectionBrand === null)) return true;
  const byBrand = new Map<string, string[]>();
  for (const { key, connectionBrand } of proxied)
    if (connectionBrand !== null && connectionBrand !== chatBrand)
      byBrand.set(connectionBrand, [
        ...(byBrand.get(connectionBrand) ?? []),
        key,
      ]);
  const missing = await Promise.all(
    [...byBrand].map(([connectionBrand, keys]) =>
      missingCloudUsableCuratedMcpKeys(connectionBrand, keys),
    ),
  );
  return missing.some((keys) => keys.size > 0);
}

export type CapabilityPresenceContext = Omit<
  CapabilityBundleProducerContext,
  'brandExternalId'
> & { readonly brandExternalId: string | null };

function curatedCatalogKeysOf(
  skills: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  plugins: ReadonlyArray<{ readonly source: string; readonly name: string }>,
): string[] {
  return [
    ...namesFrom(skills, CLOUD_CURATED_SKILL_SOURCE_ID),
    ...namesFrom(plugins, CLOUD_CURATED_PLUGIN_MARKETPLACE_ID),
  ];
}

function refsOfKind(
  provenance: Pick<CapabilityBundleProvenance, 'resolved'>,
  kind: 'skill' | 'plugin',
): Array<{ readonly source: string; readonly name: string }> {
  return provenance.resolved.flatMap((entry) => {
    if (entry.kind !== kind) return [];
    const slash = entry.ref.indexOf('/');
    if (slash <= 0) return [];
    return [
      { source: entry.ref.slice(0, slash), name: entry.ref.slice(slash + 1) },
    ];
  });
}

function namesFrom(
  refs: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  source: string,
): string[] {
  return [
    ...new Set(
      refs.filter((ref) => ref.source === source).map((ref) => ref.name),
    ),
  ];
}

async function customSkillsState(
  provenance: Pick<CapabilityBundleProvenance, 'resolved'>,
  skills: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  ctx: Pick<CapabilityBundleProducerContext, 'user' | 'ownerOrganizationId'>,
): Promise<{ readonly left: boolean; readonly changed: readonly string[] }> {
  const ids = namesFrom(skills, CLOUD_CUSTOM_SKILL_SOURCE_ID).filter(isUuid);
  if (ids.length === 0) return { left: false, changed: [] };
  const visible = await prisma.customSkill.findMany({
    where: {
      externalId: { in: ids },
      AND: [
        buildCloudWorkspaceCustomSkillVisibilityWhere(
          ctx.user,
          ctx.ownerOrganizationId,
        ),
      ],
    },
    select: { externalId: true, contentHash: true },
  });
  const recorded = new Map<string, string | undefined>();
  for (const entry of provenance.resolved)
    if (
      entry.kind === 'skill' &&
      entry.ref.startsWith(`${CLOUD_CUSTOM_SKILL_SOURCE_ID}/`)
    )
      recorded.set(
        entry.ref.slice(CLOUD_CUSTOM_SKILL_SOURCE_ID.length + 1),
        entry.contentHash,
      );
  return {
    left: visible.length < ids.length,
    changed: visible
      .filter((row) => recorded.get(row.externalId) !== row.contentHash)
      .map((row) => row.externalId),
  };
}

async function curatedCatalogRefsLeft(
  skills: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  plugins: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  brandExternalId: string,
): Promise<boolean> {
  const skillKeys = namesFrom(skills, CLOUD_CURATED_SKILL_SOURCE_ID);
  const pluginKeys = namesFrom(plugins, CLOUD_CURATED_PLUGIN_MARKETPLACE_ID);
  if (skillKeys.length === 0 && pluginKeys.length === 0) return false;
  const missing = await missingCuratedCatalogKeys(brandExternalId, {
    skillKeys,
    pluginKeys,
  });
  return missing.skillKeys.length > 0 || missing.pluginKeys.length > 0;
}

async function marketplaceRefsLeft(
  skills: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  plugins: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  ctx: CapabilityBundleProducerContext,
): Promise<boolean> {
  const pluginRefs = marketplaceRefsOf([], plugins);
  const skillRefs = marketplaceRefsOf(skills, []);
  if (pluginRefs.length === 0 && skillRefs.length === 0) return false;
  if (!(await isCloudPluginMarketplacesEnabled())) return true;
  const or: Prisma.MarketplacePluginWhereInput[] = [
    ...pluginRefs.map((ref) => ({
      marketplace: { externalId: ref.externalId },
      pluginKey: ref.name,
    })),
    ...skillRefs.map((ref) => ({
      marketplace: { externalId: ref.externalId },
      memberInventory: {
        path: ['skills'],
        array_contains: [{ name: ref.name }],
      },
    })),
  ];
  const rows = await prisma.marketplacePlugin.findMany({
    where: {
      OR: or,
      syncError: null,
      contentHash: { not: null },
      capabilityMaterializerVersion: CANOPY_COMPATIBILITY_VERSION,
      marketplace: {
        pinnedRevision: { not: null },
        AND: [
          cloudWorkspaceMarketplaceVisibilityWhere(
            ctx.user,
            ctx.brandExternalId,
            ctx.ownerOrganizationId,
          ),
        ],
      },
    },
    select: {
      pluginKey: true,
      memberInventory: true,
      marketplace: { select: { externalId: true } },
    },
  });
  const pluginPresent = (ref: { externalId: string; name: string }): boolean =>
    rows.some(
      (row) =>
        row.marketplace.externalId === ref.externalId &&
        row.pluginKey === ref.name,
    );
  const skillPresent = (ref: { externalId: string; name: string }): boolean =>
    rows.some(
      (row) =>
        row.marketplace.externalId === ref.externalId &&
        inventoryListsSkill(row.memberInventory, ref.name),
    );
  return !pluginRefs.every(pluginPresent) || !skillRefs.every(skillPresent);
}

function marketplaceRefsOf(
  skills: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  plugins: ReadonlyArray<{ readonly source: string; readonly name: string }>,
): Array<{ readonly externalId: string; readonly name: string }> {
  const prefix = 'marketplace:';
  return [...skills, ...plugins].flatMap((ref) => {
    const externalId = ref.source.startsWith(prefix)
      ? ref.source.slice(prefix.length)
      : '';
    return isUuid(externalId) ? [{ externalId, name: ref.name }] : [];
  });
}

function inventoryListsSkill(inventory: unknown, name: string): boolean {
  if (typeof inventory !== 'object' || inventory === null) return false;
  const skills: unknown = Reflect.get(inventory, 'skills');
  return (
    Array.isArray(skills) &&
    skills.some(
      (skill: unknown) =>
        typeof skill === 'object' &&
        skill !== null &&
        Reflect.get(skill, 'name') === name,
    )
  );
}
