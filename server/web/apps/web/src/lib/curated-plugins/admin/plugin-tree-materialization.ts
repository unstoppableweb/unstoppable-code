import { buildCapabilityCatalogProjection } from '@/lib/capabilities/capability-catalog-projection';
import { createHash } from 'node:crypto';
import {
  buildPluginMemberInventory,
  CANOPY_COMPATIBILITY_VERSION,
  projectClaudePluginForCodex,
  type ClaudePluginManifest,
  type PluginFileContent,
  type PluginMemberInventory,
} from '@canopy/plugin-interop';
import type { CapabilityBundleFileTreeEntry } from '@canopy/protocol/capability-bundle';
import { MAX_CAPABILITY_BUNDLE_MATERIALIZED_TREE_BYTES } from '@/lib/capabilities/cloud-chat-capabilities';
import { curatedPluginProjectionCatalogWhere } from '@/lib/curated-plugins/catalog-visibility';
import {
  capabilityBlobHashesFromManifests,
  deleteOrphanedCapabilityBlobs,
  lockCapabilityBlobReferences,
} from '@/lib/capabilities/capability-blob-gc';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../../generated/client';
import { PluginCatalogAdminServiceError } from './errors';

export const CORE_CAPABILITY_BLOB_MAX_BYTES = 4 * 1024 * 1024;
const SKILL_DOCUMENT_PATH = 'SKILL.md';
export const CURATED_PLUGIN_TREE_MAX_FILES = 512;
/**
 * Admin writes must not accept a plugin tree pair that can never fit in the
 * producer's aggregate materialized-tree budget, even when selected alone.
 */
export const CURATED_PLUGIN_MAX_MATERIALIZED_BYTES =
  MAX_CAPABILITY_BUNDLE_MATERIALIZED_TREE_BYTES;

export const CURATED_PLUGIN_TREE_PREFLIGHT_SELECT = {
  id: true,
  key: true,
  contentHash: true,
  claudeTreeManifest: true,
  codexTreeManifest: true,
  name: true,
  shortDescription: true,
  version: true,
  authorName: true,
  docsUrl: true,
  categories: true,
  skills: {
    where: { curatedSkill: { active: true } },
    select: {
      sortOrder: true,
      curatedSkill: {
        select: {
          key: true,
          active: true,
          files: {
            select: {
              path: true,
              size: true,
              referenceFile: { select: { size: true } },
            },
            orderBy: { path: 'asc' },
          },
        },
      },
    },
    orderBy: [{ sortOrder: 'asc' }, { curatedSkill: { key: 'asc' } }],
  },
} satisfies Prisma.CuratedPluginSelect;

export const CURATED_PLUGIN_TREE_SOURCE_SELECT = {
  id: true,
  key: true,
  contentHash: true,
  name: true,
  shortDescription: true,
  version: true,
  authorName: true,
  docsUrl: true,
  categories: true,
  claudeTreeManifest: true,
  codexTreeManifest: true,
  skills: {
    where: { curatedSkill: { active: true } },
    select: {
      sortOrder: true,
      curatedSkill: {
        select: {
          key: true,
          active: true,
          files: {
            select: {
              path: true,
              content: true,
              referenceFile: { select: { content: true } },
            },
            orderBy: { path: 'asc' },
          },
        },
      },
    },
    orderBy: [{ sortOrder: 'asc' }, { curatedSkill: { key: 'asc' } }],
  },
} satisfies Prisma.CuratedPluginSelect;

export type CuratedPluginTreeSource = Prisma.CuratedPluginGetPayload<{
  select: typeof CURATED_PLUGIN_TREE_SOURCE_SELECT;
}>;

export type CuratedPluginTreePreflight = Prisma.CuratedPluginGetPayload<{
  select: typeof CURATED_PLUGIN_TREE_PREFLIGHT_SELECT;
}>;

export const CURATED_PLUGIN_QUALIFIED_REFERENCE_SELECT = {
  key: true,
  skills: {
    where: { curatedSkill: { active: true } },
    select: {
      curatedSkill: {
        select: {
          key: true,
          files: {
            where: { path: SKILL_DOCUMENT_PATH },
            select: {
              path: true,
              content: true,
              referenceFile: { select: { content: true } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.CuratedPluginSelect;

interface CuratedPluginQualifiedReferenceSource {
  key: string;
  skills: ReadonlyArray<{
    curatedSkill: {
      key: string;
      files?: ReadonlyArray<{
        path: string;
        content: string | null;
        referenceFile: { content: string } | null;
      }>;
    };
  }>;
}

export interface CapabilityBlobWrite {
  sha256: string;
  content: Buffer;
  size: number;
}

function prismaBytes(content: Buffer): Uint8Array<ArrayBuffer> {
  if (content.buffer instanceof ArrayBuffer) {
    return new Uint8Array(
      content.buffer,
      content.byteOffset,
      content.byteLength,
    );
  }
  return Uint8Array.from(content);
}

export interface CuratedPluginTreeArtifacts {
  pluginKey: string;
  sourceContentHash: string;
  capabilityRevisionHash: string;
  capabilityMaterializerVersion: number;
  capabilityProjectionCatalogHash: string;
  claudeTree: { entries: CapabilityBundleFileTreeEntry[] };
  codexTree: { entries: CapabilityBundleFileTreeEntry[] };
  memberInventory: PluginMemberInventory;
  /** Namespaced source/projection paths, retained for deterministic tests. */
  files: ReadonlyMap<string, Buffer>;
  blobs: readonly CapabilityBlobWrite[];
}

export interface PluginTreeArtifactInput {
  pluginKey: string;
  categories: readonly string[];
  manifest: ClaudePluginManifest | null;
  rawManifest?: Readonly<Record<string, unknown>>;
  files: ReadonlyMap<string, PluginFileContent>;
  /** Optional richer source used only for inventory, never for projection. */
  inventoryManifest?: ClaudePluginManifest | null;
  inventoryFiles?: ReadonlyMap<string, PluginFileContent>;
  qualifiedReferenceMap?: ReadonlyMap<string, string>;
  projectionCatalogHash?: string;
  sourceContentHash?: string;
  errorSubject?: string;
}

export interface CuratedPluginTreeStore {
  loadPluginPreflight(
    pluginId: number,
  ): Promise<CuratedPluginTreePreflight | null>;
  loadPluginContent(
    pluginId: number,
    sourceContentHash: string,
  ): Promise<CuratedPluginTreeSource | null>;
  loadQualifiedReferenceCatalog(): Promise<CuratedPluginQualifiedReferenceCatalog>;
  createBlobs(blobs: readonly CapabilityBlobWrite[]): Promise<void>;
  saveArtifacts(
    pluginId: number,
    artifacts: CuratedPluginTreeArtifacts,
  ): Promise<boolean>;
  deleteOrphanedBlobs(candidateHashes: readonly string[]): Promise<void>;
}

export interface CuratedPluginQualifiedReferenceCatalog {
  references: ReadonlyMap<string, string>;
  catalogHash: string;
}

export interface CuratedPluginProjectionCatalogSnapshot {
  readonly catalogHash: string | null;
  readonly catalogGeneration: bigint;
}

export interface CuratedPluginProjectionCatalogRefreshFence {
  readonly catalogGeneration: bigint;
  readonly catalogSnapshot: string;
}

interface CuratedPluginProjectionCatalogStateRead {
  catalog_hash: string | null;
  catalog_generation: bigint;
  is_current: boolean;
}

async function loadCuratedPluginProjectionCatalogStateRead(
  db: Prisma.TransactionClient | typeof prisma,
): Promise<CuratedPluginProjectionCatalogStateRead> {
  const rows = await db.$queryRaw<CuratedPluginProjectionCatalogStateRead[]>(
    Prisma.sql`
      SELECT
        state.catalog_hash,
        GREATEST(
          state.catalog_generation,
          COALESCE((
            SELECT MAX(invalidation.generation)
            FROM curated_plugin_projection_catalog_invalidations AS invalidation
          ), 0)
        ) AS catalog_generation,
        NOT EXISTS (
          SELECT 1
          FROM curated_plugin_projection_catalog_invalidations AS invalidation
          WHERE invalidation.writer_xid <> state.publisher_xid
            AND NOT pg_visible_in_snapshot(
              invalidation.writer_xid::TEXT::xid8,
              state.catalog_snapshot::pg_snapshot
            )
        ) AS is_current
      FROM curated_plugin_projection_catalog_state AS state
      WHERE state.id = 1
    `,
  );
  const state = rows[0];
  if (state === undefined) {
    throw new PluginCatalogAdminServiceError(
      503,
      'Curated plugin projection catalog state is unavailable',
    );
  }
  return state;
}

/** One constant-size snapshot used to fence request-time artifact reads. */
export async function loadCuratedPluginProjectionCatalogSnapshot(
  db: Prisma.TransactionClient | typeof prisma,
): Promise<CuratedPluginProjectionCatalogSnapshot> {
  const state = await loadCuratedPluginProjectionCatalogStateRead(db);
  return {
    catalogHash: state.is_current ? state.catalog_hash : null,
    catalogGeneration: state.catalog_generation,
  };
}

/** Terminal O(1) fence after selected plugin rows and blobs have been read. */
export async function isCuratedPluginProjectionCatalogGenerationCurrent(
  db: Prisma.TransactionClient | typeof prisma,
  expectedGeneration: bigint,
): Promise<boolean> {
  const state = await loadCuratedPluginProjectionCatalogStateRead(db);
  return state.is_current && state.catalog_generation === expectedGeneration;
}

/** One bounded row read used by request-time artifact validation. */
export async function loadCuratedPluginProjectionCatalogHash(
  db: Prisma.TransactionClient | typeof prisma,
): Promise<string | null> {
  return (await loadCuratedPluginProjectionCatalogSnapshot(db)).catalogHash;
}

/** Captures the non-blocking invalidation generation before catalog reads. */
export async function loadCuratedPluginProjectionCatalogGeneration(
  db: Prisma.TransactionClient | typeof prisma,
): Promise<bigint> {
  return (await loadCuratedPluginProjectionCatalogRefreshFence(db))
    .catalogGeneration;
}

/**
 * Captures the committed invalidation frontier and MVCC snapshot before a
 * catalog refresh reads any projection inputs. The final publication rejects
 * every committed old-writer event that was not visible here.
 */
export async function loadCuratedPluginProjectionCatalogRefreshFence(
  db: Prisma.TransactionClient | typeof prisma,
): Promise<CuratedPluginProjectionCatalogRefreshFence> {
  const rows = await db.$queryRaw<
    Array<{ catalog_generation: bigint; catalog_snapshot: string }>
  >(
    Prisma.sql`
      SELECT
        GREATEST(
          state.catalog_generation,
          COALESCE((
            SELECT MAX(invalidation.generation)
            FROM curated_plugin_projection_catalog_invalidations AS invalidation
          ), 0)
        ) AS catalog_generation,
        pg_current_snapshot()::TEXT AS catalog_snapshot
      FROM curated_plugin_projection_catalog_state AS state
      WHERE state.id = 1
    `,
  );
  const fence = rows[0];
  if (fence === undefined) {
    throw new PluginCatalogAdminServiceError(
      503,
      'Curated plugin projection catalog generation is unavailable',
    );
  }
  return {
    catalogGeneration: fence.catalog_generation,
    catalogSnapshot: fence.catalog_snapshot,
  };
}

/**
 * Publishes the catalog hash only after the caller has refreshed every
 * runtime-visible projection in the same transaction.
 */
export async function saveCuratedPluginProjectionCatalogHash(
  db: Prisma.TransactionClient | typeof prisma,
  catalogHash: string,
  expectedFence: CuratedPluginProjectionCatalogRefreshFence,
): Promise<void> {
  const rows = await db.$queryRaw<Array<{ id: number }>>(
    Prisma.sql`
      WITH publication AS (
        SELECT
          pg_current_snapshot()::TEXT AS catalog_snapshot,
          pg_current_xact_id()::TEXT::BIGINT AS publisher_xid
      ), current_generation AS (
        SELECT GREATEST(
          state.catalog_generation,
          COALESCE((
            SELECT MAX(invalidation.generation)
            FROM curated_plugin_projection_catalog_invalidations AS invalidation
          ), 0)
        ) AS generation
        FROM curated_plugin_projection_catalog_state AS state
        WHERE state.id = 1
      )
      UPDATE curated_plugin_projection_catalog_state AS state
      SET catalog_hash = ${catalogHash},
          catalog_generation = ${expectedFence.catalogGeneration},
          catalog_snapshot = publication.catalog_snapshot,
          publisher_xid = publication.publisher_xid,
          updated_at = CURRENT_TIMESTAMP
      FROM publication, current_generation
      WHERE state.id = 1
        AND current_generation.generation = ${expectedFence.catalogGeneration}
        AND NOT EXISTS (
          SELECT 1
          FROM curated_plugin_projection_catalog_invalidations AS invalidation
          WHERE invalidation.writer_xid <> publication.publisher_xid
            AND NOT pg_visible_in_snapshot(
              invalidation.writer_xid::TEXT::xid8,
              ${expectedFence.catalogSnapshot}::pg_snapshot
            )
        )
      RETURNING state.id
    `,
  );
  if (rows.length === 0) {
    throw new PluginCatalogAdminServiceError(
      503,
      'Curated plugin projection catalog changed during refresh; retry required',
    );
  }
  await db.$queryRaw(
    Prisma.sql`
      DELETE FROM curated_plugin_projection_catalog_invalidations AS invalidation
      USING curated_plugin_projection_catalog_state AS state
      WHERE state.id = 1
        AND (
          invalidation.writer_xid = state.publisher_xid
          OR pg_visible_in_snapshot(
            invalidation.writer_xid::TEXT::xid8,
            state.catalog_snapshot::pg_snapshot
          )
        )
    `,
  );
}

function byteContent(content: PluginFileContent): Buffer {
  return typeof content === 'string'
    ? Buffer.from(content, 'utf8')
    : Buffer.from(content);
}

function contentByteLength(content: PluginFileContent): number {
  return typeof content === 'string'
    ? Buffer.byteLength(content, 'utf8')
    : content.byteLength;
}

function treeByteLength(files: ReadonlyMap<string, PluginFileContent>): number {
  let total = 0;
  for (const content of files.values()) total += contentByteLength(content);
  return total;
}

function assertTreeFileCount(
  subject: string,
  label: 'Claude' | 'Codex',
  files: ReadonlyMap<string, PluginFileContent>,
): void {
  if (files.size > CURATED_PLUGIN_TREE_MAX_FILES) {
    throw new Error(
      `${subject} ${label} tree exceeds ${String(CURATED_PLUGIN_TREE_MAX_FILES)} files (received ${String(files.size)})`,
    );
  }
}

function assertTreeFileCountValue(
  pluginKey: string,
  label: 'Claude' | 'Codex',
  fileCount: number,
): void {
  if (fileCount > CURATED_PLUGIN_TREE_MAX_FILES) {
    throw new Error(
      `curated plugin "${pluginKey}" ${label} tree exceeds ${String(CURATED_PLUGIN_TREE_MAX_FILES)} files (received ${String(fileCount)})`,
    );
  }
}

function assertAggregateBytes(subject: string, bytes: number): void {
  if (bytes > CURATED_PLUGIN_MAX_MATERIALIZED_BYTES) {
    throw new Error(
      `${subject} exceeds ${String(CURATED_PLUGIN_MAX_MATERIALIZED_BYTES)} aggregate materialized bytes (received ${String(bytes)})`,
    );
  }
}

function manifestAndBlobs(
  subject: string,
  files: ReadonlyMap<string, PluginFileContent>,
): {
  entries: CapabilityBundleFileTreeEntry[];
  blobs: CapabilityBlobWrite[];
} {
  const entries: CapabilityBundleFileTreeEntry[] = [];
  const blobs: CapabilityBlobWrite[] = [];
  for (const [path, content] of [...files.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    const bytes = byteContent(content);
    if (bytes.byteLength > CORE_CAPABILITY_BLOB_MAX_BYTES) {
      throw new Error(
        `${subject} file "${path}" exceeds agentic-core's 4 MiB capability blob limit`,
      );
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    entries.push({ path, sha256, size: bytes.byteLength });
    blobs.push({ sha256, content: bytes, size: bytes.byteLength });
  }
  return { entries, blobs };
}

function capabilityRevisionHash(input: {
  pluginKey: string;
  claudeTree: readonly CapabilityBundleFileTreeEntry[];
  codexTree: readonly CapabilityBundleFileTreeEntry[];
  memberInventory: PluginMemberInventory;
  projectionCatalogHash: string;
}): string {
  return createHash('sha256')
    .update('curated-plugin-capability:v1\0')
    .update(
      JSON.stringify({
        materializerVersion: CANOPY_COMPATIBILITY_VERSION,
        projectionCatalogHash: input.projectionCatalogHash,
        pluginKey: input.pluginKey,
        claudeTree: input.claudeTree,
        codexTree: input.codexTree,
        memberInventory: input.memberInventory,
      }),
    )
    .digest('hex');
}

function effectiveFileContent(
  pluginKey: string,
  skillKey: string,
  file: CuratedPluginTreeSource['skills'][number]['curatedSkill']['files'][number],
): string {
  const content = file.referenceFile?.content ?? file.content;
  if (content === null) {
    throw new Error(
      `curated plugin "${pluginKey}" skill "${skillKey}" file "${file.path}" has no effective content`,
    );
  }
  return content;
}

interface ClaudeManifestSource {
  key: string;
  version: string | null;
  shortDescription: string;
  authorName: string | null;
  docsUrl: string | null;
  skills: readonly unknown[];
}

function claudeManifest(plugin: ClaudeManifestSource): ClaudePluginManifest {
  return {
    name: plugin.key,
    ...(plugin.version === null ? {} : { version: plugin.version }),
    description: plugin.shortDescription,
    ...(plugin.authorName === null
      ? {}
      : { author: { name: plugin.authorName } }),
    ...(plugin.docsUrl === null ? {} : { homepage: plugin.docsUrl }),
    ...(plugin.skills.length === 0 ? {} : { skills: './skills/' }),
  };
}

function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Cloud-curated plugins contain linked skills only, so their selection-wide
 * Claude-to-Codex reference map is stable from plugin and skill keys alone.
 * Building it across the active catalog converts references such as
 * `/beta:main` while each plugin tree is still materialized independently.
 */
export function curatedPluginQualifiedReferenceMap(
  plugins: readonly CuratedPluginQualifiedReferenceSource[],
): Map<string, string> {
  const references = new Map<string, string>();
  for (const plugin of plugins) {
    for (const link of plugin.skills) {
      const qualifiedName = `${plugin.key}:${qualifiedReferenceSkillName(link.curatedSkill)}`;
      references.set(qualifiedName, `$${qualifiedName}`);
    }
  }
  return references;
}

function qualifiedReferenceSkillName(
  skill: CuratedPluginQualifiedReferenceSource['skills'][number]['curatedSkill'],
): string {
  const document = skill.files?.find(
    (file) => file.path === SKILL_DOCUMENT_PATH,
  );
  const content = document?.referenceFile?.content ?? document?.content;
  if (content === undefined || content === null) return skill.key;
  const inventory = buildPluginMemberInventory({
    files: new Map([[`skills/${skill.key}/${SKILL_DOCUMENT_PATH}`, content]]),
    manifest: null,
  });
  return inventory.skills[0]?.name ?? skill.key;
}

export function curatedPluginProjectionCatalogHash(
  plugins: readonly CuratedPluginQualifiedReferenceSource[],
): string {
  const catalog = plugins
    .map((plugin) => ({
      pluginKey: plugin.key,
      skillNames: plugin.skills
        .map((link) => qualifiedReferenceSkillName(link.curatedSkill))
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    }))
    .sort((left, right) =>
      left.pluginKey < right.pluginKey
        ? -1
        : left.pluginKey > right.pluginKey
          ? 1
          : 0,
    );
  return createHash('sha256')
    .update('curated-plugin-projection-catalog:v1\0')
    .update(JSON.stringify(catalog))
    .digest('hex');
}

export async function loadCuratedPluginQualifiedReferenceCatalog(
  db: Prisma.TransactionClient | typeof prisma,
): Promise<CuratedPluginQualifiedReferenceCatalog> {
  const plugins = await db.curatedPlugin.findMany({
    where: curatedPluginProjectionCatalogWhere(),
    select: CURATED_PLUGIN_QUALIFIED_REFERENCE_SELECT,
    orderBy: { id: 'asc' },
  });
  return {
    references: curatedPluginQualifiedReferenceMap(plugins),
    catalogHash: curatedPluginProjectionCatalogHash(plugins),
  };
}

function effectiveDeclaredFileSize(
  pluginKey: string,
  skillKey: string,
  file: CuratedPluginTreePreflight['skills'][number]['curatedSkill']['files'][number],
): number {
  const size = file.referenceFile?.size ?? file.size;
  if (size === null) {
    throw new Error(
      `curated plugin "${pluginKey}" skill "${skillKey}" file "${file.path}" has no effective declared size`,
    );
  }
  return size;
}

/** Reject impossible trees using metadata only, before any file body query. */
function assertCuratedPluginTreePreflight(
  plugin: CuratedPluginTreePreflight,
): void {
  let fileCount = 1;
  let sourceBytes = Buffer.byteLength(
    renderJson(claudeManifest(plugin)),
    'utf8',
  );
  for (const link of plugin.skills) {
    if (!link.curatedSkill.active) continue;
    for (const file of link.curatedSkill.files) {
      fileCount += 1;
      const size = effectiveDeclaredFileSize(
        plugin.key,
        link.curatedSkill.key,
        file,
      );
      sourceBytes += size;
    }
  }
  assertTreeFileCountValue(plugin.key, 'Claude', fileCount);
  // The source tree is part of the aggregate pair, so exceeding the aggregate
  // ceiling here is sufficient to reject without hydrating any bodies.
  assertAggregateBytes(`curated plugin "${plugin.key}"`, sourceBytes);
}

/** Pure, deterministic tree assembly used by admin writes and the backfill. */
export function buildCuratedPluginTreeArtifacts(
  plugin: CuratedPluginTreeSource,
  qualifiedReferenceMap?: ReadonlyMap<string, string>,
  projectionCatalogHash = curatedPluginProjectionCatalogHash([]),
): CuratedPluginTreeArtifacts {
  const manifest = claudeManifest(plugin);
  const claudeFiles = new Map<string, PluginFileContent>();
  claudeFiles.set('.claude-plugin/plugin.json', renderJson(manifest));
  for (const link of plugin.skills) {
    if (!link.curatedSkill.active) continue;
    for (const file of link.curatedSkill.files) {
      claudeFiles.set(
        `skills/${link.curatedSkill.key}/${file.path}`,
        effectiveFileContent(plugin.key, link.curatedSkill.key, file),
      );
    }
  }
  return buildPluginTreeArtifacts({
    pluginKey: plugin.key,
    categories: plugin.categories,
    manifest,
    rawManifest: JSON.parse(renderJson(manifest)),
    files: claudeFiles,
    qualifiedReferenceMap,
    projectionCatalogHash,
    sourceContentHash: plugin.contentHash,
    errorSubject: `curated plugin "${plugin.key}"`,
  });
}

/** Shared capped projection/blob assembly for curated and marketplace trees. */
export function buildPluginTreeArtifacts(
  input: PluginTreeArtifactInput,
): CuratedPluginTreeArtifacts {
  const subject = input.errorSubject ?? `plugin "${input.pluginKey}"`;
  const projectionCatalogHash =
    input.projectionCatalogHash ?? curatedPluginProjectionCatalogHash([]);
  assertTreeFileCount(subject, 'Claude', input.files);
  const claudeBytes = treeByteLength(input.files);
  // Reject an oversized source tree before projection or Buffer construction.
  assertAggregateBytes(subject, claudeBytes);

  const sourceMemberInventory = buildPluginMemberInventory({
    files: input.inventoryFiles ?? input.files,
    manifest: input.inventoryManifest ?? input.manifest,
  });
  const projection = projectClaudePluginForCodex({
    pluginName: input.pluginKey,
    category: input.categories[0] ?? 'other',
    pluginRoot: `plugins/codex/${input.pluginKey}`,
    manifest: input.manifest,
    ...(input.rawManifest === undefined
      ? {}
      : { rawManifest: input.rawManifest }),
    files: input.files,
    ...(input.qualifiedReferenceMap === undefined
      ? {}
      : { qualifiedReferenceMap: input.qualifiedReferenceMap }),
    includeMcpServers: false,
  });
  assertTreeFileCount(subject, 'Codex', projection.files);
  assertAggregateBytes(subject, claudeBytes + treeByteLength(projection.files));
  const claude = manifestAndBlobs(subject, input.files);
  const codex = manifestAndBlobs(subject, projection.files);
  const memberInventory: PluginMemberInventory = {
    ...sourceMemberInventory,
    codexGeneratedSkillNames: Object.fromEntries(
      projection.generatedSkillNames,
    ),
  };
  const revisionHash = capabilityRevisionHash({
    pluginKey: input.pluginKey,
    claudeTree: claude.entries,
    codexTree: codex.entries,
    memberInventory,
    projectionCatalogHash,
  });

  const blobs = new Map<string, CapabilityBlobWrite>();
  for (const blob of [...claude.blobs, ...codex.blobs]) {
    blobs.set(blob.sha256, blob);
  }
  const files = new Map<string, Buffer>();
  for (const [path, content] of input.files) {
    files.set(`claude/${path}`, byteContent(content));
  }
  for (const [path, content] of projection.files) {
    files.set(`codex/${path}`, byteContent(content));
  }

  return {
    pluginKey: input.pluginKey,
    sourceContentHash: input.sourceContentHash ?? '',
    capabilityRevisionHash: revisionHash,
    capabilityMaterializerVersion: CANOPY_COMPATIBILITY_VERSION,
    capabilityProjectionCatalogHash: projectionCatalogHash,
    claudeTree: { entries: claude.entries },
    codexTree: { entries: codex.entries },
    memberInventory,
    files,
    blobs: [...blobs.values()].sort((left, right) =>
      left.sha256 < right.sha256 ? -1 : left.sha256 > right.sha256 ? 1 : 0,
    ),
  };
}

export async function materializeCuratedPluginTrees(
  store: CuratedPluginTreeStore,
  pluginId: number,
): Promise<CuratedPluginTreeArtifacts | null> {
  const preflight = await store.loadPluginPreflight(pluginId);
  if (preflight === null) return null;
  assertCuratedPluginTreePreflight(preflight);
  const plugin = await store.loadPluginContent(pluginId, preflight.contentHash);
  if (plugin === null || plugin.contentHash !== preflight.contentHash) {
    return null;
  }
  const qualifiedReferenceCatalog = await store.loadQualifiedReferenceCatalog();
  const artifacts = buildCuratedPluginTreeArtifacts(
    plugin,
    qualifiedReferenceCatalog.references,
    qualifiedReferenceCatalog.catalogHash,
  );
  const cleanupCandidates = capabilityBlobHashesFromManifests([
    preflight.claudeTreeManifest,
    preflight.codexTreeManifest,
    artifacts.claudeTree.entries,
    artifacts.codexTree.entries,
  ]);
  await store.createBlobs(artifacts.blobs);
  const saved = await store.saveArtifacts(pluginId, artifacts);
  await store.deleteOrphanedBlobs(cleanupCandidates);
  return saved ? artifacts : null;
}

function inputJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value));
}

/** Prisma adapter kept here so assembly stays independently unit-testable. */
export function curatedPluginTreeStore(
  db: Prisma.TransactionClient | typeof prisma,
  qualifiedReferenceCatalog?: CuratedPluginQualifiedReferenceCatalog,
): CuratedPluginTreeStore {
  return {
    loadPluginPreflight(pluginId) {
      return db.curatedPlugin.findUnique({
        where: { id: pluginId },
        select: CURATED_PLUGIN_TREE_PREFLIGHT_SELECT,
      });
    },
    loadPluginContent(pluginId, sourceContentHash) {
      return db.curatedPlugin.findFirst({
        where: { id: pluginId, contentHash: sourceContentHash },
        select: CURATED_PLUGIN_TREE_SOURCE_SELECT,
      });
    },
    async loadQualifiedReferenceCatalog() {
      return (
        qualifiedReferenceCatalog ??
        loadCuratedPluginQualifiedReferenceCatalog(db)
      );
    },
    async createBlobs(blobs) {
      if (blobs.length === 0) return;
      await db.capabilityBlob.createMany({
        data: blobs.map((blob) => ({
          sha256: blob.sha256,
          content: prismaBytes(blob.content),
          size: blob.size,
        })),
        skipDuplicates: true,
      });
    },
    async saveArtifacts(pluginId, artifacts) {
      await db.capabilityPluginRevision.createMany({
        data: [
          {
            revisionHash: artifacts.capabilityRevisionHash,
            pluginKey: artifacts.pluginKey,
            memberInventory: inputJson(artifacts.memberInventory),
          },
        ],
        skipDuplicates: true,
      });
      const result = await db.curatedPlugin.updateMany({
        // PostgreSQL rechecks this predicate after waiting on a concurrent
        // writer. A backfill that read an older plugin revision therefore
        // cannot attach its stale manifests to the newer content hash.
        where: {
          id: pluginId,
          contentHash: artifacts.sourceContentHash,
        },
        data: {
          catalogProjection: inputJson(
            buildCapabilityCatalogProjection(
              artifacts.memberInventory,
              artifacts.claudeTree.entries,
              artifacts.codexTree.entries,
            ),
          ),
          claudeTreeManifest: inputJson(artifacts.claudeTree.entries),
          codexTreeManifest: inputJson(artifacts.codexTree.entries),
          memberInventory: inputJson(artifacts.memberInventory),
          capabilityRevisionHash: artifacts.capabilityRevisionHash,
          capabilityMaterializerVersion:
            artifacts.capabilityMaterializerVersion,
          capabilityProjectionCatalogHash:
            artifacts.capabilityProjectionCatalogHash,
        },
      });
      return result.count === 1;
    },
    deleteOrphanedBlobs(candidateHashes) {
      return deleteOrphanedCapabilityBlobs(db, candidateHashes);
    },
  };
}

export async function materializeCuratedPluginTreesInDb(
  db: Prisma.TransactionClient | typeof prisma,
  pluginId: number,
  qualifiedReferenceCatalog?: CuratedPluginQualifiedReferenceCatalog,
): Promise<CuratedPluginTreeArtifacts | null> {
  // This transaction also collects orphans, so avoid a shared-to-exclusive lock upgrade.
  await lockCapabilityBlobReferences(db, 'exclusive');
  return materializeCuratedPluginTrees(
    curatedPluginTreeStore(db, qualifiedReferenceCatalog),
    pluginId,
  );
}
