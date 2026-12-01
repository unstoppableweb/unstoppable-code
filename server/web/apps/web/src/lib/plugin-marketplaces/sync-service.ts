import { isDesktopMarketplaceSourceSpec } from './desktop-source';
import { buildCapabilityCatalogProjection } from '@/lib/capabilities/capability-catalog-projection';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import {
  parseHarnessCompatibility,
  type HarnessCompatibility,
} from '@canopy/protocol/plugins';
import { summarizeSkillAudit, type SkillAuditResult } from './skill-audit';
import {
  loadMarketplaceSnapshot,
  parseStoredMarketplaceSourceSpec,
  type MarketplaceSnapshot,
} from './snapshot-loader';
import {
  capabilityBlobHashesFromManifests,
  deleteOrphanedCapabilityBlobs,
  lockCapabilityBlobReferences,
} from '@/lib/capabilities/capability-blob-gc';

interface StoredMarketplaceForSync {
  id: number;
  sourceSpec: unknown;
  pinnedRevision: string | null;
  syncStatus: 'PENDING' | 'SYNCED' | 'ERROR';
  syncGeneration: number;
  plugins: Array<{ pluginKey: string; contentHash: string | null }>;
  /** Present so SYSTEM seeds keep their operator-chosen display name. */
  ownerType?: 'USER' | 'TEAM' | 'ORGANIZATION' | 'SYSTEM';
  displayName?: string;
}

export const MARKETPLACE_MAX_STORED_BLOB_OBJECTS = 4096;
export const MARKETPLACE_MAX_STORED_BLOB_BYTES = 64 * 1024 * 1024;

export interface MarketplaceDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/**
 * The staged snapshot's per-plugin preview metadata. Carried on every sync
 * result because a staged (not yet promoted) marketplace has no
 * `marketplacePlugin` rows — this is the only way the confirmation UI can
 * show the user what a confirm would install.
 */
export interface MarketplaceSyncResultPlugin {
  harnessCompatibility?: HarnessCompatibility;
  pluginKey: string;
  name: string;
  description: string;
  syncError: string | null;
  hooksStripped: boolean;
  mcpOnly: boolean;
  /** GitHub tree URL of the plugin root at the previewed commit. */
  sourceUrl: string | null;
  /** Declared plugin manifest license; null when the manifest has none. */
  license: string | null;
  /** Plugin-level roll-up of the advisory skill audit; null when none was stored. */
  securityAudit: SkillAuditResult | null;
}

export interface MarketplaceSyncResult {
  applied: boolean;
  status: 'preview' | 'applied' | 'revision-mismatch';
  revision: string;
  diff: MarketplaceDiff;
  plugins: MarketplaceSyncResultPlugin[];
  // The generation this sync attempt claimed. Clients pass it back with
  // staged cleanup DELETEs as an ownership token: any other flow's later
  // sync claims a newer generation, so a stale cleanup matches nothing.
  syncGeneration: number;
}

export interface MarketplaceSyncRequest {
  confirm: boolean;
  expectedRevision?: string;
}

export interface PluginMarketplaceSyncStore {
  load(id: number): Promise<StoredMarketplaceForSync | null>;
  claim(id: number, expectedGeneration: number): Promise<number | null>;
  promote(
    id: number,
    snapshot: MarketplaceSnapshot,
    syncGeneration: number,
  ): Promise<boolean>;
  markError(
    id: number,
    message: string,
    syncGeneration: number,
  ): Promise<boolean>;
}

export interface MarketplaceSyncDependencies {
  loadSnapshot?: typeof loadMarketplaceSnapshot;
  requireConfirmation?: boolean;
  // Reports the generation this sync successfully claimed. Registration uses
  // it to scope failed-sync cleanup to its OWN sync attempt: a concurrent
  // adopter's later sync claims a newer generation, so a generation-
  // conditioned delete can never remove a row another flow is working on.
  onClaimed?: (syncGeneration: number) => void;
  /**
   * The snapshot a desktop marketplace's upload built (CAN-6176 D13). A
   * desktop marketplace changes only this way; a sync without it is refused.
   */
  uploadedSnapshot?: () => Promise<MarketplaceSnapshot>;
}

export class PluginMarketplaceSyncError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'PluginMarketplaceSyncError';
  }
}

export class MarketplaceBlobQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarketplaceBlobQuotaError';
  }
}

function inputJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value));
}

export function truncateMarketplaceDisplayName(value: string): string {
  return Array.from(value).slice(0, 96).join('');
}

export function diffMarketplacePlugins(
  previous: readonly { pluginKey: string; contentHash: string | null }[],
  next: readonly { pluginKey: string; contentHash: string | null }[],
): MarketplaceDiff {
  const oldHashes = new Map(
    previous.map((plugin) => [plugin.pluginKey, plugin.contentHash]),
  );
  const newHashes = new Map(
    next.map((plugin) => [plugin.pluginKey, plugin.contentHash]),
  );
  return {
    added: [...newHashes.keys()].filter((key) => !oldHashes.has(key)).sort(),
    removed: [...oldHashes.keys()].filter((key) => !newHashes.has(key)).sort(),
    changed: [...newHashes.keys()]
      .filter(
        (key) =>
          oldHashes.has(key) && oldHashes.get(key) !== newHashes.get(key),
      )
      .sort(),
  };
}

function assertMarketplaceBlobQuota(snapshot: MarketplaceSnapshot): void {
  if (snapshot.blobs.length > MARKETPLACE_MAX_STORED_BLOB_OBJECTS) {
    throw new MarketplaceBlobQuotaError(
      `Marketplace persistent blob object quota exceeded (${String(MARKETPLACE_MAX_STORED_BLOB_OBJECTS)})`,
    );
  }
  let bytes = 0;
  for (const blob of snapshot.blobs) {
    bytes += blob.size;
    if (bytes > MARKETPLACE_MAX_STORED_BLOB_BYTES) {
      throw new MarketplaceBlobQuotaError(
        `Marketplace persistent blob byte quota exceeded (${String(MARKETPLACE_MAX_STORED_BLOB_BYTES)})`,
      );
    }
  }
}

function replacedBlobHashes(
  plugins: readonly {
    claudeTreeManifest: unknown;
    codexProjectionManifest: unknown;
  }[],
): string[] {
  return capabilityBlobHashesFromManifests(
    plugins.flatMap((plugin) => [
      plugin.claudeTreeManifest,
      plugin.codexProjectionManifest,
    ]),
  );
}

function syncResultPlugins(
  snapshot: MarketplaceSnapshot,
): MarketplaceSyncResultPlugin[] {
  return snapshot.plugins.map((plugin) => ({
    harnessCompatibility: parseHarnessCompatibility(
      plugin.harnessCompatibility,
    ),
    pluginKey: plugin.pluginKey,
    name: plugin.name,
    description: plugin.description,
    syncError: plugin.syncError,
    hooksStripped: plugin.hooksStripped,
    mcpOnly: plugin.mcpOnly,
    sourceUrl: plugin.sourceUrl,
    license: plugin.license,
    securityAudit: summarizeSkillAudit(plugin.skillAudit),
  }));
}

/** Stage completely, optionally diff, then promote in one store transaction. */
export async function syncPluginMarketplace(
  store: PluginMarketplaceSyncStore,
  id: number,
  request: MarketplaceSyncRequest,
  dependencies: MarketplaceSyncDependencies = {},
): Promise<MarketplaceSyncResult> {
  const marketplace = await store.load(id);
  if (marketplace === null) {
    throw new PluginMarketplaceSyncError(404, 'Plugin marketplace not found');
  }
  if (
    (marketplace.pinnedRevision !== null ||
      dependencies.requireConfirmation === true) &&
    request.confirm &&
    request.expectedRevision === undefined
  ) {
    throw new PluginMarketplaceSyncError(
      400,
      'expectedRevision is required when confirm is true',
    );
  }
  const syncGeneration = await store.claim(id, marketplace.syncGeneration);
  if (syncGeneration === null) {
    throw new PluginMarketplaceSyncError(
      409,
      'Marketplace sync was superseded by a newer request',
    );
  }
  dependencies.onClaimed?.(syncGeneration);
  try {
    const snapshot = isDesktopMarketplaceSourceSpec(marketplace.sourceSpec)
      ? await (
          dependencies.uploadedSnapshot ??
          ((): never => {
            throw new PluginMarketplaceSyncError(
              409,
              'A desktop marketplace changes only by upload from its desktop',
            );
          })
        )()
      : await (dependencies.loadSnapshot ?? loadMarketplaceSnapshot)(
          parseStoredMarketplaceSourceSpec(marketplace.sourceSpec),
        );
    const diff = diffMarketplacePlugins(marketplace.plugins, snapshot.plugins);
    const plugins = syncResultPlugins(snapshot);
    // A SYSTEM seed is named by the operator, not by the upstream manifest;
    // an allowlisted subset of `openai/plugins` must not promote as
    // "openai-curated" as if it were the whole catalog.
    const promotable: MarketplaceSnapshot =
      marketplace.ownerType === 'SYSTEM' &&
      marketplace.displayName !== undefined
        ? { ...snapshot, displayName: marketplace.displayName }
        : snapshot;
    const confirmationRequired =
      marketplace.pinnedRevision !== null ||
      dependencies.requireConfirmation === true;
    if (confirmationRequired && !request.confirm) {
      return {
        applied: false,
        status: 'preview',
        revision: snapshot.revision,
        diff,
        plugins,
        syncGeneration,
      };
    }
    if (
      confirmationRequired &&
      request.expectedRevision !== snapshot.revision
    ) {
      return {
        applied: false,
        status: 'revision-mismatch',
        revision: snapshot.revision,
        diff,
        plugins,
        syncGeneration,
      };
    }
    assertMarketplaceBlobQuota(promotable);
    if (!(await store.promote(id, promotable, syncGeneration))) {
      throw new PluginMarketplaceSyncError(
        409,
        'Marketplace sync was superseded by a newer request',
      );
    }
    return {
      applied: true,
      status: 'applied',
      revision: snapshot.revision,
      diff,
      plugins,
      syncGeneration,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await store.markError(id, message, syncGeneration);
    throw error;
  }
}

export function prismaPluginMarketplaceSyncStore(): PluginMarketplaceSyncStore {
  return {
    load(id) {
      return prisma.pluginMarketplace.findUnique({
        where: { id },
        select: {
          id: true,
          sourceSpec: true,
          pinnedRevision: true,
          syncStatus: true,
          syncGeneration: true,
          ownerType: true,
          displayName: true,
          plugins: {
            select: { pluginKey: true, contentHash: true },
            orderBy: { pluginKey: 'asc' },
          },
        },
      });
    },
    async claim(id, expectedGeneration) {
      const result = await prisma.pluginMarketplace.updateMany({
        where: { id, syncGeneration: expectedGeneration },
        data: { syncGeneration: { increment: 1 } },
      });
      return result.count === 1 ? expectedGeneration + 1 : null;
    },
    async promote(id, snapshot, syncGeneration) {
      return prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<
          Array<{ sync_generation: number }>
        >(Prisma.sql`
          SELECT sync_generation
          FROM plugin_marketplaces
          WHERE id = ${id}
          FOR UPDATE
        `);
        if (locked[0]?.sync_generation !== syncGeneration) return false;
        // This transaction also collects orphans, so avoid a shared-to-exclusive lock upgrade.
        await lockCapabilityBlobReferences(tx, 'exclusive');
        const previousPlugins = await tx.marketplacePlugin.findMany({
          where: { marketplaceId: id },
          select: {
            claudeTreeManifest: true,
            codexProjectionManifest: true,
          },
        });
        if (snapshot.blobs.length > 0) {
          await tx.capabilityBlob.createMany({
            data: snapshot.blobs.map((blob) => ({
              sha256: blob.sha256,
              content: Uint8Array.from(blob.content),
              size: blob.size,
            })),
            skipDuplicates: true,
          });
        }
        const capabilityRevisions = snapshot.plugins.flatMap((plugin) =>
          plugin.contentHash === null || plugin.memberInventory === null
            ? []
            : [
                {
                  revisionHash: plugin.contentHash,
                  pluginKey: plugin.pluginKey,
                  memberInventory: inputJson(plugin.memberInventory),
                },
              ],
        );
        if (capabilityRevisions.length > 0) {
          await tx.capabilityPluginRevision.createMany({
            data: capabilityRevisions,
            skipDuplicates: true,
          });
        }
        await tx.marketplacePlugin.deleteMany({ where: { marketplaceId: id } });
        if (snapshot.plugins.length > 0) {
          await tx.marketplacePlugin.createMany({
            data: snapshot.plugins.map((plugin) => ({
              marketplaceId: id,
              pluginKey: plugin.pluginKey,
              name: plugin.name,
              description: plugin.description,
              version: plugin.version,
              author:
                plugin.author === null
                  ? Prisma.DbNull
                  : inputJson(plugin.author),
              categories: plugin.categories,
              contentHash: plugin.contentHash,
              harnessCompatibility: (() => {
                if (plugin.retainedHarnessCompatibility !== undefined) {
                  return plugin.retainedHarnessCompatibility === null
                    ? Prisma.DbNull
                    : inputJson(plugin.retainedHarnessCompatibility);
                }
                const parsed = parseHarnessCompatibility(
                  plugin.harnessCompatibility,
                );
                return parsed === undefined ? Prisma.DbNull : inputJson(parsed);
              })(),
              capabilityMaterializerVersion:
                plugin.capabilityMaterializerVersion,
              memberInventory:
                plugin.memberInventory === null
                  ? Prisma.DbNull
                  : inputJson(plugin.memberInventory),
              catalogProjection: inputJson(
                buildCapabilityCatalogProjection(
                  plugin.memberInventory,
                  plugin.claudeTreeManifest,
                  plugin.codexProjectionManifest,
                ),
              ),
              claudeTreeManifest:
                plugin.claudeTreeManifest === null
                  ? Prisma.DbNull
                  : inputJson(plugin.claudeTreeManifest),
              codexProjectionManifest:
                plugin.codexProjectionManifest === null
                  ? Prisma.DbNull
                  : inputJson(plugin.codexProjectionManifest),
              skillAudit:
                plugin.skillAudit === null
                  ? Prisma.DbNull
                  : inputJson(plugin.skillAudit),
              hasSkills: plugin.hasSkills,
              hasCommands: plugin.hasCommands,
              hasAgents: plugin.hasAgents,
              mcpOnly: plugin.mcpOnly,
              hooksStripped: plugin.hooksStripped,
              syncError: plugin.syncError,
              sourceUrl: plugin.sourceUrl,
              license: plugin.license,
              desktopSourceId: plugin.desktopSource?.id ?? null,
              desktopSourceLabel: plugin.desktopSource?.label ?? null,
              tryNowPrompt: plugin.tryNowPrompt ?? null,
              homepage: plugin.homepage,
              logoUrl: plugin.logoUrl,
              logoPath: plugin.logoPath,
              authorName: plugin.authorName,
              readme: plugin.readme,
              readmeTruncated: plugin.readmeTruncated,
            })),
          });
        }
        const promoted = await tx.pluginMarketplace.updateMany({
          where: { id, syncGeneration },
          data: {
            displayName: truncateMarketplaceDisplayName(snapshot.displayName),
            pinnedRevision: snapshot.revision,
            syncStatus: 'SYNCED',
            lastSyncAt: new Date(),
            lastSyncError: null,
          },
        });
        if (promoted.count !== 1) return false;
        await deleteOrphanedCapabilityBlobs(
          tx,
          replacedBlobHashes(previousPlugins),
        );
        return true;
      });
    },
    async markError(id, message, syncGeneration) {
      const result = await prisma.pluginMarketplace.updateMany({
        where: { id, syncGeneration },
        data: {
          syncStatus: 'ERROR',
          lastSyncAt: new Date(),
          lastSyncError: message.slice(0, 50_000),
        },
      });
      return result.count === 1;
    },
  };
}

export async function deletePluginMarketplaceInDb(
  id: number,
  options: { onlyIfStaged?: boolean; expectedSyncGeneration?: number } = {},
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const plugins = await tx.marketplacePlugin.findMany({
      where: { marketplaceId: id },
      select: {
        claudeTreeManifest: true,
        codexProjectionManifest: true,
      },
    });
    // onlyIfStaged makes cleanup deletion state-conditional INSIDE the
    // transaction: a confirmation that promoted the row (pinning a revision)
    // concurrently can never lose it to a stale client cleanup DELETE.
    // expectedSyncGeneration narrows further to one specific sync attempt: a
    // concurrent adopter's sync claims a newer generation, so the creator's
    // failed-sync cleanup matches nothing once an adopter is active.
    const deleted = await tx.pluginMarketplace.deleteMany({
      where: {
        id,
        ...(options.onlyIfStaged === true ? { pinnedRevision: null } : {}),
        ...(options.expectedSyncGeneration === undefined
          ? {}
          : { syncGeneration: options.expectedSyncGeneration }),
      },
    });
    if (deleted.count === 0) return false;
    await deleteOrphanedCapabilityBlobs(tx, replacedBlobHashes(plugins));
    return true;
  });
}

export async function syncPluginMarketplaceInDb(
  id: number,
  request: MarketplaceSyncRequest,
  dependencies: MarketplaceSyncDependencies = {},
): Promise<MarketplaceSyncResult> {
  return syncPluginMarketplace(
    prismaPluginMarketplaceSyncStore(),
    id,
    request,
    dependencies,
  );
}
