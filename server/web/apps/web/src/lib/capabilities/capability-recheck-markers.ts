import {
  capabilityUnavailableDisposition,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import { CANOPY_COMPATIBILITY_VERSION } from '@canopy/plugin-interop';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { buildCloudWorkspaceCustomSkillVisibilityWhere } from '@/lib/shared-resources/shared-resource-auth';
import { cloudWorkspaceMarketplaceVisibilityWhere } from '@/lib/plugin-marketplaces/marketplace-service';
import { isUuid } from '@/lib/uuid';
import { isCuratedPluginCatalogEnabled } from '@/lib/feature-flags/curated-plugins';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { loadCuratedPluginProjectionCatalogSnapshot } from '@/lib/curated-plugins/admin/plugin-tree-materialization';
import {
  curatedMcpCloudStandings,
  type CuratedMcpCloudStanding,
} from '@/lib/curated-mcp/catalog-service';
import {
  CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
  CLOUD_CURATED_SKILL_SOURCE_ID,
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
} from './capability-catalog-service';

/**
 * Recovery markers for selected capabilities a bundle kept but could not
 * carry for a reason that can clear (REG-3042): the curated catalog off, a
 * marketplace ingest that failed or is still rebuilding, files not yet
 * stored, a custom skill that did not parse, a curated MCP server that is
 * desktop only, out of the brand's catalog, or skipped for its connection.
 * The producer stamps each such record with what its cause depended on; the
 * pre-turn check recomputes that and rebuilds only when it moved, so a cause
 * that persists never rebuilds a chat per turn. Both sides call
 * {@link currentRecheckMarkers}, so they agree by construction.
 */

/** Reasons a later change to the capability's source can clear. */
export const RETRYABLE_CONTENT_REASONS: ReadonlySet<string> = new Set([
  'catalog_disabled',
  'marketplace_sync_failed',
  'awaiting_rematerialization',
  'files_unavailable',
  'invalid_skill',
  'partial',
]);

/** A direct skill or plugin record whose cause can clear. */
function isRetryableContentRecord(record: CapabilityUnavailable): boolean {
  return (
    record.ref.kind !== 'mcpServer' &&
    record.ref.via.kind === 'direct' &&
    capabilityUnavailableDisposition(record) !== 'gone' &&
    RETRYABLE_CONTENT_REASONS.has(record.reason)
  );
}

/**
 * Reasons a curated MCP server is skipped that a catalog change can clear or
 * turn into gone for good. A connection skip is also marked: its server can
 * still be deleted or delisted, which a rebuild then prunes.
 */
const CURATED_MCP_RECHECK_REASONS: ReadonlySet<string> = new Set([
  'desktop_only',
  'removed_from_catalog',
  'deleted',
  'files_unavailable',
  'not_connected',
  'needs_reconnect',
  'turned_off',
  'connections_unavailable',
]);

/**
 * A curated MCP server record, direct or brought by a plugin, whose cause
 * depends on where the server stands in the catalog. Custom servers have no
 * catalog entry: their deletion is read from the owner's connections.
 */
function isCuratedMcpRecheckRecord(record: CapabilityUnavailable): boolean {
  return (
    record.ref.kind === 'mcpServer' &&
    !record.ref.serverId.startsWith('custom:') &&
    capabilityUnavailableDisposition(record) !== 'gone' &&
    CURATED_MCP_RECHECK_REASONS.has(record.reason)
  );
}

/** A record that carries a recovery marker. */
export function isRecheckableRecord(record: CapabilityUnavailable): boolean {
  return isRetryableContentRecord(record) || isCuratedMcpRecheckRecord(record);
}

/** Stable key of a record's ref, to match a marker to its record. */
export function recheckKey(record: CapabilityUnavailable): string {
  const { ref } = record;
  return ref.kind === 'skill'
    ? `skill:${ref.sourceId}/${ref.skillName}`
    : ref.kind === 'plugin'
      ? `plugin:${ref.marketplaceId}/${ref.pluginName}`
      : `mcp:${ref.serverId}/${ref.configId}`;
}

type Source =
  | { readonly kind: 'custom'; readonly externalId: string }
  | { readonly kind: 'marketplace'; readonly externalId: string }
  | { readonly kind: 'curated' };

function sourceOf(record: CapabilityUnavailable): Source | null {
  const { ref } = record;
  if (ref.kind === 'skill') {
    if (ref.sourceId === CLOUD_CUSTOM_SKILL_SOURCE_ID)
      return isUuid(ref.skillName)
        ? { kind: 'custom', externalId: ref.skillName }
        : null;
    if (ref.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID)
      return { kind: 'curated' };
    if (ref.sourceId.startsWith('marketplace:')) {
      const externalId = ref.sourceId.slice('marketplace:'.length);
      return isUuid(externalId) ? { kind: 'marketplace', externalId } : null;
    }
    return null;
  }
  if (ref.kind === 'plugin') {
    if (ref.marketplaceId === CLOUD_CURATED_PLUGIN_MARKETPLACE_ID)
      return { kind: 'curated' };
    const externalId = ref.marketplaceId.slice('marketplace:'.length);
    return ref.marketplaceId.startsWith('marketplace:') && isUuid(externalId)
      ? { kind: 'marketplace', externalId }
      : null;
  }
  return null;
}

/** How long one process trusts the curated projection generation it read. */
export const CURATED_GENERATION_TTL_MS = 30_000;

let curatedGeneration: {
  readonly expiresAt: number;
  readonly value: Promise<string>;
} | null = null;

function cachedCuratedGeneration(now: number): Promise<string> {
  if (curatedGeneration && curatedGeneration.expiresAt > now)
    return curatedGeneration.value;
  const value = loadCuratedPluginProjectionCatalogSnapshot(prisma).then(
    (snapshot) => snapshot.catalogGeneration.toString(),
  );
  const entry = { expiresAt: now + CURATED_GENERATION_TTL_MS, value };
  curatedGeneration = entry;
  value.catch((): void => {
    if (curatedGeneration === entry) curatedGeneration = null;
  });
  return value;
}

/** The workspace owner whose custom skills and marketplaces a bundle reads. */
export interface RecheckOwner {
  readonly user: CurrentCanopyApiUser;
  readonly ownerOrganizationId: number | null;
}

/** Options for {@link currentRecheckMarkers}. */
export interface RecheckMarkerOptions {
  /** The catalog brand the chat's bundle is built against. */
  readonly brandExternalId: string | null;
  /**
   * Who custom skills and marketplaces are read as, by the producer's own
   * visibility, so one no longer shared with the owner reads as missing;
   * null when there is no caller to read as.
   */
  readonly owner: RecheckOwner | null;
  readonly now?: number;
}

/**
 * The current marker of each record in `records` that carries one, keyed by
 * {@link recheckKey}: every read goes out at once. Curated records are
 * answered from per-process caches; a curated MCP server's cached standing is
 * trusted only when it matches the marker the record carries, and otherwise
 * read fresh, so a stale cache never moves a marker. Every such record gets
 * a marker, so a missing one only ever means a bundle from before markers.
 */
export async function currentRecheckMarkers(
  records: readonly CapabilityUnavailable[],
  { brandExternalId, owner, now = Date.now() }: RecheckMarkerOptions,
): Promise<ReadonlyMap<string, string>> {
  const [content, servers] = await Promise.all([
    contentMarkers(
      records.filter(isRetryableContentRecord),
      { owner, brandExternalId },
      now,
    ),
    curatedMcpMarkers(
      records.filter(isCuratedMcpRecheckRecord),
      brandExternalId,
      now,
    ),
  ]);
  return new Map([...content, ...servers]);
}

function curatedMcpMarker(standing: CuratedMcpCloudStanding): string {
  return `curated-mcp:${standing}`;
}

/**
 * Where each skipped curated server stands for the brand. It holds still while
 * that does, `curated-mcp:missing` included, so a deleted server a plugin
 * still brings does not rebuild every turn.
 */
async function curatedMcpMarkers(
  records: readonly CapabilityUnavailable[],
  brandExternalId: string | null,
  now: number,
): Promise<ReadonlyMap<string, string>> {
  if (records.length === 0) return new Map();
  const recorded = new Map<string, Set<string>>();
  for (const { ref, recheck } of records)
    if (ref.kind === 'mcpServer' && recheck !== undefined)
      recorded.set(
        ref.serverId,
        (recorded.get(ref.serverId) ?? new Set()).add(recheck),
      );
  const standings = await curatedMcpCloudStandings(
    brandExternalId,
    records.flatMap(({ ref }) =>
      ref.kind === 'mcpServer' ? [ref.serverId] : [],
    ),
    (key, cached) => recorded.get(key)?.has(curatedMcpMarker(cached)) === true,
    now,
  );
  const markers = new Map<string, string>();
  for (const record of records) {
    const standing =
      record.ref.kind === 'mcpServer'
        ? standings.get(record.ref.serverId)
        : undefined;
    if (standing !== undefined)
      markers.set(recheckKey(record), curatedMcpMarker(standing));
  }
  return markers;
}

/**
 * The markers of skill and plugin records whose content may resolve. Custom
 * skills and marketplaces are read as the workspace owner, by the filters
 * the producer resolves them with; with no owner (or, for a marketplace, no
 * brand) to read as, such a record holds at the marker it carries.
 */
async function contentMarkers(
  retryable: readonly CapabilityUnavailable[],
  {
    owner,
    brandExternalId,
  }: Pick<RecheckMarkerOptions, 'owner' | 'brandExternalId'>,
  now: number,
): Promise<ReadonlyMap<string, string>> {
  if (retryable.length === 0) return new Map();
  const markers = new Map<string, string>();
  const sources = retryable.flatMap((record) => {
    const source = sourceOf(record);
    const unscoped =
      (source?.kind === 'custom' && owner === null) ||
      (source?.kind === 'marketplace' &&
        (owner === null || brandExternalId === null));
    if (!unscoped) return [{ record, source }];
    if (record.recheck !== undefined)
      markers.set(recheckKey(record), record.recheck);
    return [];
  });
  const customIds = [
    ...new Set(
      sources.flatMap(({ source }) =>
        source?.kind === 'custom' ? [source.externalId] : [],
      ),
    ),
  ];
  const marketplaceIds = [
    ...new Set(
      sources.flatMap(({ source }) =>
        source?.kind === 'marketplace' ? [source.externalId] : [],
      ),
    ),
  ];
  const curated = sources.some(({ source }) => source?.kind === 'curated');
  const [customRows, marketplaceRows, curatedOn, generation, marketplacesOn] =
    await Promise.all([
      customIds.length === 0 || owner === null
        ? []
        : prisma.customSkill.findMany({
            where: {
              externalId: { in: customIds },
              AND: [
                buildCloudWorkspaceCustomSkillVisibilityWhere(
                  owner.user,
                  owner.ownerOrganizationId,
                ),
              ],
            },
            select: { externalId: true, updatedAt: true },
          }),
      marketplaceIds.length === 0 || owner === null || brandExternalId === null
        ? []
        : prisma.pluginMarketplace.findMany({
            where: {
              externalId: { in: marketplaceIds },
              AND: [
                cloudWorkspaceMarketplaceVisibilityWhere(
                  owner.user,
                  brandExternalId,
                  owner.ownerOrganizationId,
                ),
              ],
            },
            select: {
              externalId: true,
              syncGeneration: true,
              plugins: {
                select: { updatedAt: true },
                orderBy: { updatedAt: 'desc' },
                take: 1,
              },
            },
          }),
      curated ? isCuratedPluginCatalogEnabled() : false,
      curated ? cachedCuratedGeneration(now) : '',
      marketplaceIds.length === 0 ? false : isCloudPluginMarketplacesEnabled(),
    ]);
  const custom = new Map(
    customRows.map((row) => [row.externalId, row.updatedAt.toISOString()]),
  );
  const marketplace = new Map(
    marketplaceRows.map((row) => [
      row.externalId,
      `${String(row.syncGeneration)}:${row.plugins[0]?.updatedAt.toISOString() ?? ''}`,
    ]),
  );
  for (const { record, source } of sources) {
    markers.set(
      recheckKey(record),
      markerOf(source, {
        custom,
        marketplace,
        curatedOn,
        marketplacesOn,
        generation,
      }),
    );
  }
  return markers;
}

/** The marker of one source, from what was read. */
function markerOf(
  source: Source | null,
  read: {
    readonly custom: ReadonlyMap<string, string>;
    readonly marketplace: ReadonlyMap<string, string>;
    readonly curatedOn: boolean;
    readonly marketplacesOn: boolean;
    readonly generation: string;
  },
): string {
  const revision = (marker: string): string =>
    `${marker}@${String(CANOPY_COMPATIBILITY_VERSION)}`;
  if (source === null) return 'source:missing';
  if (source.kind === 'curated')
    return read.curatedOn
      ? revision(`curated:${read.generation}`)
      : 'curated:off';
  if (source.kind === 'marketplace' && !read.marketplacesOn)
    return 'marketplace:off';
  const current =
    source.kind === 'custom'
      ? read.custom.get(source.externalId)
      : read.marketplace.get(source.externalId);
  return current === undefined
    ? `${source.kind}:missing`
    : revision(`${source.kind}:${current}`);
}

/**
 * Whether a recheckable record's cause may have cleared: its marker moved, or
 * it has none, which only a bundle from before markers lacks: it is rebuilt
 * once and gains them.
 */
export function recheckMoved(
  records: readonly CapabilityUnavailable[],
  current: ReadonlyMap<string, string>,
): boolean {
  return records
    .filter(isRecheckableRecord)
    .some(
      (record) =>
        record.recheck === undefined ||
        current.get(recheckKey(record)) !== record.recheck,
    );
}
