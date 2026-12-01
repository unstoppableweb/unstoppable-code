import type { CapabilityBundleProvenance } from '@canopy/protocol/capability-bundle';
import { CANOPY_COMPATIBILITY_VERSION } from '@canopy/plugin-interop';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { buildCloudWorkspaceCustomSkillVisibilityWhere } from '@/lib/shared-resources/shared-resource-auth';
import { missingCuratedCatalogKeys } from '@/lib/curated-plugins/catalog-keys-cache';
import { cloudWorkspaceMarketplaceVisibilityWhere } from '@/lib/plugin-marketplaces/marketplace-service';
import { missingCloudUsableCuratedMcpKeys } from '@/lib/curated-mcp/catalog-service';
import { isCuratedPluginCatalogEnabled } from '@/lib/feature-flags/curated-plugins';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import type { Prisma } from '../../../generated/client';
import type { CapabilityBundleProducerContext } from './capability-bundle-producer';
import {
  CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
  CLOUD_CURATED_SKILL_SOURCE_ID,
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
} from './capability-catalog-service';

/**
 * Which capabilities a bundle CARRIES have since left what the producer would
 * resolve (REG-3042): a skill or plugin it resolved that the same
 * visibility-scoped reads no longer find, or a curated MCP server it reaches
 * that is no longer in the brand's cloud catalog. A pinned bundle keeps
 * working with content its selection lost access to until something rebuilds
 * it; the pre-turn reconcile asks this to know when to.
 *
 * A custom skill that is still visible but whose content moved since the
 * bundle resolved it (its stored content hash differs from the one the
 * bundle recorded, or the bundle recorded none) is in `changed`, by its
 * external id (CAN-6751): not
 * a hazard, since the owner may still use it, but a reason to rebuild, so a
 * chat never keeps running a skill's older SKILL.md once it was updated.
 *
 * Only a cheap trigger, never the verdict: the rebuild it causes runs the
 * producer, which decides what is gone. Every read here mirrors the producer's
 * own filter, so a rebuild always resolves what this saw as present and the
 * check cannot ask for a rebuild every turn. Only refs the bundle resolved are
 * read, so a bundle whose capabilities are all unavailable reads nothing.
 *
 * Latency: the check runs before every turn, so it costs one round trip in
 * the common case. Curated skills, plugins and MCP servers are answered from
 * per-process caches of the brand's catalog (refreshed every 30 seconds, and
 * at once by a catalog write on the same process), so a warm turn makes no
 * curated read. Those caches can be behind a write another process took, so
 * a curated key they miss is confirmed against the database before it counts
 * as left: a second round trip, only when something looks gone. Only refs
 * scoped to the workspace owner, custom skills and marketplace refs, are read
 * every turn, and those reads go out together.
 *
 * What left is told apart by what guards it: `content`
 * is skill or plugin material the bundle carries itself, and
 * `directMcpServers` are curated servers it reaches at their own URL, which
 * nothing downstream stops once delivered; `proxiedMcpServers` are account
 * servers the MCP proxy refuses on its own, by the chat's brand and by the
 * brand each connection was made under, as the proxy checks both. Read
 * failures propagate.
 *
 * With no brand (REG-3042: a recipient's turn on a chat whose catalog brand
 * is not known yet), only what no brand decides is read: custom skills.
 * Curated content, marketplace refs, and servers reached at their own URL
 * are then `unverifiable`; proxied servers are left to the proxy, which
 * checks the brand signed into the bundle.
 */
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

/**
 * A curated server a bundle reaches through an account connection, with the
 * brand that connection was made under (null once that brand is gone).
 */
export interface ProxiedCuratedMcpServer {
  readonly key: string;
  readonly connectionBrand: string | null;
}

/**
 * Whether the proxy refuses a carried server for its connection's own brand
 * (REG-3042): that brand is gone, or no longer lists the server. A
 * connection made under the chat's brand is answered by the chat brand's
 * check. One confirmed read per other brand, all at once.
 */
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

/** The producer context a presence check reads as; the brand may be unknown. */
export type CapabilityPresenceContext = Omit<
  CapabilityBundleProducerContext,
  'brandExternalId'
> & { readonly brandExternalId: string | null };

/** Every curated skill and plugin key the refs name. */
function curatedCatalogKeysOf(
  skills: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  plugins: ReadonlyArray<{ readonly source: string; readonly name: string }>,
): string[] {
  return [
    ...namesFrom(skills, CLOUD_CURATED_SKILL_SOURCE_ID),
    ...namesFrom(plugins, CLOUD_CURATED_PLUGIN_MARKETPLACE_ID),
  ];
}

/** `<source>/<name>` refs of one kind, split at the first `/`. */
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

/**
 * Whether a custom skill the bundle resolved is no longer visible to the
 * owner (`left`), and the visible ones whose content moved since the bundle
 * recorded it (`changed`), from one read of the visible rows.
 */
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

/**
 * Curated skills and plugins the brand's catalog no longer serves, or all of
 * them while the curated catalog is switched off: from the cached catalog
 * keys, with a key the cache misses confirmed against the database.
 */
async function curatedCatalogRefsLeft(
  skills: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  plugins: ReadonlyArray<{ readonly source: string; readonly name: string }>,
  brandExternalId: string,
): Promise<boolean> {
  const skillKeys = namesFrom(skills, CLOUD_CURATED_SKILL_SOURCE_ID);
  const pluginKeys = namesFrom(plugins, CLOUD_CURATED_PLUGIN_MARKETPLACE_ID);
  if (skillKeys.length === 0 && pluginKeys.length === 0) return false;
  if (!(await isCuratedPluginCatalogEnabled())) return true;
  const missing = await missingCuratedCatalogKeys(brandExternalId, {
    skillKeys,
    pluginKeys,
  });
  return missing.skillKeys.length > 0 || missing.pluginKeys.length > 0;
}

/**
 * Marketplace plugins and skills by the producer's resolution rule: a
 * visible, pinned marketplace, a plugin row without a sync error, with
 * content built by this runtime, and for a skill, listed in its inventory.
 */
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

/** The marketplace refs among `skills` and `plugins`, skills first. */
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
