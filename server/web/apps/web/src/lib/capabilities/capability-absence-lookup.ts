import type { CapabilityUnavailableReason } from '@canopy/protocol/capability-bundle';
import { prisma } from '@/lib/prisma';
import { buildCloudWorkspaceCustomSkillVisibilityWhere } from '@/lib/shared-resources/shared-resource-auth';
import { curatedPluginCatalogWhere } from '@/lib/curated-plugins/catalog-visibility';
import { cloudWorkspaceMarketplaceVisibilityWhere } from '@/lib/plugin-marketplaces/marketplace-service';
import { curatedMcpServerBrandWhere } from '@/lib/curated-mcp/catalog-service';
import type { Prisma } from '../../../generated/client';
import type { CapabilityBundleProducerContext } from './capability-bundle-producer';

/**
 * Why a selected capability the visibility-scoped catalog reads did not find
 * is missing (REG-3042). `gone` is only ever answered from a read that
 * ignores visibility and confirms the row is deleted, hidden from this
 * account, or out of this brand's catalog; anything that still looks usable
 * on that second read (a write that landed between the two reads, a
 * marketplace still syncing) is a temporary `unavailable`. Database errors
 * propagate: an unanswered question never reads as gone.
 */
export type CapabilityAbsence =
  | {
      readonly disposition: 'gone';
      readonly reason: Extract<
        CapabilityUnavailableReason,
        'deleted' | 'no_access' | 'removed_from_catalog'
      >;
      readonly displayName?: string;
    }
  | {
      readonly disposition: 'unavailable';
      readonly reason: Extract<
        CapabilityUnavailableReason,
        'awaiting_rematerialization' | 'files_unavailable'
      >;
      readonly displayName?: string;
    };

const DELETED: CapabilityAbsence = { disposition: 'gone', reason: 'deleted' };

function gone(
  reason: 'no_access' | 'removed_from_catalog',
  displayName: string,
): CapabilityAbsence {
  return { disposition: 'gone', reason, displayName };
}

/**
 * No longer shared with this workspace's owner. Its name is someone else's
 * data now, so it is never read for the answer.
 */
const NO_ACCESS: CapabilityAbsence = {
  disposition: 'gone',
  reason: 'no_access',
};

function stillThere(
  displayName: string,
  reason:
    | 'awaiting_rematerialization'
    | 'files_unavailable' = 'files_unavailable',
): CapabilityAbsence {
  return { disposition: 'unavailable', reason, displayName };
}

/** A capability selected out of a marketplace: a plugin key or a skill name. */
export interface MarketplaceCapabilityRef {
  readonly marketplaceExternalId: string;
  readonly name: string;
}

/**
 * Every ref of each category a selection names, so the first absence asked
 * in a category answers all of that category's refs with one batch.
 */
export interface CapabilityAbsenceRefs {
  readonly customSkills: readonly string[];
  readonly curatedSkills: readonly string[];
  readonly curatedPlugins: readonly string[];
  /** Selected directly and declared by the selected curated plugins. */
  readonly curatedMcpServers: readonly string[];
  readonly marketplacePlugins: readonly MarketplaceCapabilityRef[];
  readonly marketplaceSkills: readonly MarketplaceCapabilityRef[];
}

/** Answers why each kind of selected capability is missing. */
export interface CapabilityAbsenceLookup {
  /** A custom skill: deleted, or no longer shared with the workspace's owner. */
  customSkill(externalId: string): Promise<CapabilityAbsence>;
  /** A curated skill: deleted, inactive, or in no plugin this brand serves. */
  curatedSkill(key: string): Promise<CapabilityAbsence>;
  /** A curated plugin: deleted, inactive, or not linked to this brand. */
  curatedPlugin(key: string): Promise<CapabilityAbsence>;
  /** A curated MCP server: deleted, inactive, or not linked to this brand. */
  curatedMcpServer(key: string): Promise<CapabilityAbsence>;
  /**
   * A marketplace plugin: its marketplace deleted or no longer shared, or the
   * plugin dropped from it. A marketplace that has not pinned a revision yet
   * is still syncing, not gone.
   */
  marketplacePlugin(
    marketplaceExternalId: string,
    pluginKey: string,
  ): Promise<CapabilityAbsence>;
  /** A skill selected out of a marketplace plugin, by the same rules. */
  marketplaceSkill(
    marketplaceExternalId: string,
    skillName: string,
  ): Promise<CapabilityAbsence>;
}

/**
 * Answers for `ref` from one batch over every ref `wanted` names, read on
 * the first question and shared after. A ref outside `wanted` is answered by
 * a batch of its own.
 */
function batchedLookup<Ref, Answer>(
  wanted: readonly Ref[],
  identity: (ref: Ref) => string,
  read: (refs: readonly Ref[]) => Promise<(ref: Ref) => Answer>,
): (ref: Ref) => Promise<Answer> {
  const refs = new Map<string, Ref>();
  for (const ref of wanted) refs.set(identity(ref), ref);
  let batch: Promise<(ref: Ref) => Answer> | undefined;
  return async (ref) => {
    const answer = refs.has(identity(ref))
      ? await (batch ??= read([...refs.values()]))
      : await read([ref]);
    return answer(ref);
  };
}

const byKey = (key: string): string => key;

async function readCustomSkills(
  externalIds: readonly string[],
  ctx: CapabilityBundleProducerContext,
): Promise<(externalId: string) => CapabilityAbsence> {
  const [existing, visible] = await Promise.all([
    prisma.customSkill.findMany({
      where: { externalId: { in: [...externalIds] } },
      select: { externalId: true },
    }),
    prisma.customSkill.findMany({
      where: {
        externalId: { in: [...externalIds] },
        AND: [
          buildCloudWorkspaceCustomSkillVisibilityWhere(
            ctx.user,
            ctx.ownerOrganizationId,
          ),
        ],
      },
      select: { externalId: true, name: true },
    }),
  ]);
  const exists = new Set(existing.map((row) => row.externalId));
  const names = new Map(visible.map((row) => [row.externalId, row.name]));
  return (externalId) => {
    if (!exists.has(externalId)) return DELETED;
    const name = names.get(externalId);
    return name === undefined ? NO_ACCESS : stillThere(name);
  };
}

/**
 * A curated row by key: deleted when no row has it, out of the brand's
 * catalog when the brand-scoped read misses it. Curated names are catalog
 * data, so they are read whatever the brand.
 */
function curatedAnswers(
  existing: ReadonlyArray<{ key: string; name: string }>,
  visible: ReadonlyArray<{ key: string }>,
): (key: string) => CapabilityAbsence {
  const names = new Map(existing.map((row) => [row.key, row.name]));
  const listed = new Set(visible.map((row) => row.key));
  return (key) => {
    const name = names.get(key);
    if (name === undefined) return DELETED;
    return listed.has(key)
      ? stillThere(name)
      : gone('removed_from_catalog', name);
  };
}

async function readCuratedSkills(
  keys: readonly string[],
  brandExternalId: string,
): Promise<(key: string) => CapabilityAbsence> {
  const [existing, visible] = await Promise.all([
    prisma.curatedSkill.findMany({
      where: { key: { in: [...keys] } },
      select: { key: true, name: true },
    }),
    prisma.curatedSkill.findMany({
      where: {
        key: { in: [...keys] },
        active: true,
        plugins: {
          some: { curatedPlugin: curatedPluginCatalogWhere(brandExternalId) },
        },
      },
      select: { key: true },
    }),
  ]);
  return curatedAnswers(existing, visible);
}

async function readCuratedPlugins(
  keys: readonly string[],
  brandExternalId: string,
): Promise<(key: string) => CapabilityAbsence> {
  const [existing, visible] = await Promise.all([
    prisma.curatedPlugin.findMany({
      where: { key: { in: [...keys] } },
      select: { key: true, name: true },
    }),
    prisma.curatedPlugin.findMany({
      where: {
        ...curatedPluginCatalogWhere(brandExternalId),
        key: { in: [...keys] },
      },
      select: { key: true },
    }),
  ]);
  return curatedAnswers(existing, visible);
}

async function readCuratedMcpServers(
  keys: readonly string[],
  brandExternalId: string,
): Promise<(key: string) => CapabilityAbsence> {
  const [existing, visible] = await Promise.all([
    prisma.curatedMcpServer.findMany({
      where: { key: { in: [...keys] } },
      select: { key: true, name: true },
    }),
    prisma.curatedMcpServer.findMany({
      where: {
        ...curatedMcpServerBrandWhere(brandExternalId),
        key: { in: [...keys] },
      },
      select: { key: true },
    }),
  ]);
  return curatedAnswers(existing, visible);
}

/**
 * A marketplace as this workspace's owner sees it: null when deleted,
 * `visible: false` when no longer shared with them, in which case nothing
 * about it is read.
 */
type MarketplaceSight =
  | { readonly visible: true; readonly id: number; readonly pinned: boolean }
  | { readonly visible: false }
  | null;

async function readMarketplaces(
  externalIds: readonly string[],
  ctx: CapabilityBundleProducerContext,
): Promise<(externalId: string) => MarketplaceSight> {
  const [existing, visible] = await Promise.all([
    prisma.pluginMarketplace.findMany({
      where: { externalId: { in: [...externalIds] } },
      select: { externalId: true },
    }),
    prisma.pluginMarketplace.findMany({
      where: {
        externalId: { in: [...externalIds] },
        AND: [
          cloudWorkspaceMarketplaceVisibilityWhere(
            ctx.user,
            ctx.brandExternalId,
            ctx.ownerOrganizationId,
          ),
        ],
      },
      select: { id: true, externalId: true, pinnedRevision: true },
    }),
  ]);
  const exists = new Set(existing.map((row) => row.externalId));
  const seen = new Map(
    visible.map((row): [string, MarketplaceSight] => [
      row.externalId,
      { visible: true, id: row.id, pinned: row.pinnedRevision !== null },
    ]),
  );
  return (externalId) => {
    if (!exists.has(externalId)) return null;
    return seen.get(externalId) ?? { visible: false };
  };
}

const marketplaceRefIdentity = (ref: MarketplaceCapabilityRef): string =>
  `${ref.marketplaceExternalId}\u0000${ref.name}`;

/** The marketplace each ref names, read before anything inside it is. */
async function sightsOf(
  refs: readonly MarketplaceCapabilityRef[],
  marketplace: (externalId: string) => Promise<MarketplaceSight>,
): Promise<Map<string, MarketplaceSight>> {
  const externalIds = [
    ...new Set(refs.map((ref) => ref.marketplaceExternalId)),
  ];
  return new Map(
    await Promise.all(
      externalIds.map(
        async (id): Promise<[string, MarketplaceSight]> => [
          id,
          await marketplace(id),
        ],
      ),
    ),
  );
}

/** Refs inside marketplaces the owner can still see, grouped by marketplace. */
function visibleRefs(
  refs: readonly MarketplaceCapabilityRef[],
  sights: ReadonlyMap<string, MarketplaceSight>,
): Map<number, string[]> {
  const grouped = new Map<number, string[]>();
  for (const ref of refs) {
    const sight = sights.get(ref.marketplaceExternalId);
    if (sight === null || sight === undefined || !sight.visible) continue;
    const names = grouped.get(sight.id) ?? [];
    names.push(ref.name);
    grouped.set(sight.id, names);
  }
  return grouped;
}

/** Answer a marketplace ref whose marketplace is missing or hidden. */
function marketplaceAbsence(
  sight: MarketplaceSight | undefined,
): CapabilityAbsence | { readonly id: number; readonly pinned: boolean } {
  if (sight === null || sight === undefined) return DELETED;
  if (!sight.visible) return NO_ACCESS;
  return sight;
}

function pinnedReason(
  pinned: boolean,
): 'files_unavailable' | 'awaiting_rematerialization' {
  return pinned ? 'files_unavailable' : 'awaiting_rematerialization';
}

async function readMarketplacePlugins(
  refs: readonly MarketplaceCapabilityRef[],
  marketplace: (externalId: string) => Promise<MarketplaceSight>,
): Promise<(ref: MarketplaceCapabilityRef) => CapabilityAbsence> {
  const sights = await sightsOf(refs, marketplace);
  const grouped = visibleRefs(refs, sights);
  const plugins =
    grouped.size === 0
      ? []
      : await prisma.marketplacePlugin.findMany({
          where: {
            OR: [...grouped].map(([marketplaceId, pluginKeys]) => ({
              marketplaceId,
              pluginKey: { in: pluginKeys },
            })),
          },
          select: { marketplaceId: true, pluginKey: true, name: true },
        });
  const names = new Map(
    plugins.map((plugin) => [
      `${String(plugin.marketplaceId)}\u0000${plugin.pluginKey}`,
      plugin.name,
    ]),
  );
  return (ref) => {
    const found = marketplaceAbsence(sights.get(ref.marketplaceExternalId));
    if ('disposition' in found) return found;
    const name = names.get(`${String(found.id)}\u0000${ref.name}`);
    if (name === undefined)
      return { disposition: 'gone', reason: 'removed_from_catalog' };
    return stillThere(name, pinnedReason(found.pinned));
  };
}

/**
 * Whether a plugin's member inventory lists a skill by `name`: the match the
 * inventory's JSON containment filter makes in the database.
 */
function listsSkill(inventory: Prisma.JsonValue, name: string): boolean {
  if (
    inventory === null ||
    typeof inventory !== 'object' ||
    Array.isArray(inventory)
  )
    return false;
  const skills = inventory.skills;
  return (
    Array.isArray(skills) &&
    skills.some(
      (skill) =>
        skill !== null &&
        typeof skill === 'object' &&
        !Array.isArray(skill) &&
        skill.name === name,
    )
  );
}

async function readMarketplaceSkills(
  refs: readonly MarketplaceCapabilityRef[],
  marketplace: (externalId: string) => Promise<MarketplaceSight>,
): Promise<(ref: MarketplaceCapabilityRef) => CapabilityAbsence> {
  const sights = await sightsOf(refs, marketplace);
  const grouped = visibleRefs(refs, sights);
  const plugins =
    grouped.size === 0
      ? []
      : await prisma.marketplacePlugin.findMany({
          where: {
            OR: [...grouped].flatMap(([marketplaceId, skillNames]) =>
              skillNames.map((name) => ({
                marketplaceId,
                memberInventory: {
                  path: ['skills'],
                  array_contains: [{ name }],
                },
              })),
            ),
          },
          select: { marketplaceId: true, memberInventory: true },
        });
  return (ref) => {
    const found = marketplaceAbsence(sights.get(ref.marketplaceExternalId));
    if ('disposition' in found) return found;
    const listed = plugins.some(
      (plugin) =>
        plugin.marketplaceId === found.id &&
        listsSkill(plugin.memberInventory, ref.name),
    );
    if (!listed) return gone('removed_from_catalog', ref.name);
    return stillThere(ref.name, pinnedReason(found.pinned));
  };
}

/**
 * One lookup per bundle build. Each category is read at most once, lazily on
 * its first missing ref, so a build with nothing missing reads nothing and
 * one with many missing refs in a category reads no more than one with a
 * single one: the existence read and the visibility-scoped read are issued
 * together for every ref the category names (marketplace refs add one read
 * of the plugins, or of the skills, inside the marketplaces still visible).
 */
export function createCapabilityAbsenceLookup(
  ctx: CapabilityBundleProducerContext,
  wanted: CapabilityAbsenceRefs,
): CapabilityAbsenceLookup {
  const customSkill = batchedLookup(wanted.customSkills, byKey, (ids) =>
    readCustomSkills(ids, ctx),
  );
  const curatedSkill = batchedLookup(wanted.curatedSkills, byKey, (keys) =>
    readCuratedSkills(keys, ctx.brandExternalId),
  );
  const curatedPlugin = batchedLookup(wanted.curatedPlugins, byKey, (keys) =>
    readCuratedPlugins(keys, ctx.brandExternalId),
  );
  const curatedMcpServer = batchedLookup(
    wanted.curatedMcpServers,
    byKey,
    (keys) => readCuratedMcpServers(keys, ctx.brandExternalId),
  );
  const marketplace = batchedLookup(
    [...wanted.marketplacePlugins, ...wanted.marketplaceSkills].map(
      (ref) => ref.marketplaceExternalId,
    ),
    byKey,
    (ids) => readMarketplaces(ids, ctx),
  );
  const marketplacePlugin = batchedLookup(
    wanted.marketplacePlugins,
    marketplaceRefIdentity,
    (refs) => readMarketplacePlugins(refs, marketplace),
  );
  const marketplaceSkill = batchedLookup(
    wanted.marketplaceSkills,
    marketplaceRefIdentity,
    (refs) => readMarketplaceSkills(refs, marketplace),
  );
  return {
    customSkill,
    curatedSkill,
    curatedPlugin,
    curatedMcpServer,
    marketplacePlugin: (marketplaceExternalId, name) =>
      marketplacePlugin({ marketplaceExternalId, name }),
    marketplaceSkill: (marketplaceExternalId, name) =>
      marketplaceSkill({ marketplaceExternalId, name }),
  };
}
