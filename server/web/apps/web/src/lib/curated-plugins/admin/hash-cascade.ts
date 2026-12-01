/**
 * Single source of truth for curated plugin catalog hash cascades.
 *
 * Content hashes form a three-level dependency chain:
 *
 *   CuratedReferenceFile.contentHash
 *     -> CuratedSkill.contentHash        (every skill that mounts the file)
 *       -> CuratedPlugin.contentHash     (every plugin that bundles the skill)
 *
 * The desktop sync engine treats those hashes as the change-detection key, so
 * a stale hash means a stale install that never self-heals. Every admin
 * mutation that changes a hash input therefore recomputes the affected hashes
 * **inside the same transaction** as the mutation, using the helpers below —
 * the reference-file, skill, and plugin admin services all funnel through this
 * module rather than reimplementing the rules.
 *
 * The hash formats themselves are frozen in `../hashing`; this module only
 * owns the two derivation rules that sit on top of them:
 *   1. A skill file's digest is the reference file's digest when the row is a
 *      mount, and the row's own inline digest otherwise.
 *   2. A plugin hashes only its **active** linked skills, so flipping a
 *      skill's `active` flag changes every containing plugin's hash.
 */
import { isRawSkillUserInvocable } from '@/lib/skills/skill-parser';
import { curatedPluginProjectionCatalogWhere } from '@/lib/curated-plugins/catalog-visibility';
import { computePluginContentHash, computeSkillContentHash } from '../hashing';
import { PluginCatalogAdminServiceError } from './errors';
import { Prisma } from '../../../../generated/client';
import {
  loadCuratedPluginProjectionCatalogRefreshFence,
  loadCuratedPluginQualifiedReferenceCatalog,
  materializeCuratedPluginTreesInDb,
  saveCuratedPluginProjectionCatalogHash,
} from './plugin-tree-materialization';

/**
 * The primary skill document, by the same convention the desktop skill
 * scanner, curated plugin materializer, and capability bundle producer use:
 * `SKILL.md` at the skill root. Its frontmatter `user-invocable` flag is
 * persisted on `CuratedSkill.userInvocable` (REG-2832) and must be recomputed
 * by every path that changes the effective SKILL.md content.
 */
export const SKILL_DOCUMENT_PATH = 'SKILL.md';

/**
 * Accepts both the root client and an interactive-transaction client; cascade
 * reads must run on the same client as the mutation that triggered them.
 */
type CatalogDb = Prisma.TransactionClient;

/** Keep catalog-wide admin writes below Prisma's default 5 second transaction timeout. */
export const CURATED_PLUGIN_GLOBAL_REFRESH_BUDGET_MS = 4_000;

/** One absolute deadline shared by every phase of a catalog-wide transaction. */
export function createCuratedPluginGlobalRefreshDeadline(
  budgetMs = CURATED_PLUGIN_GLOBAL_REFRESH_BUDGET_MS,
): number {
  return Date.now() + Math.max(0, budgetMs);
}

function remainingGlobalRefreshBudget(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new PluginCatalogAdminServiceError(
      503,
      `Curated plugin catalog refresh exceeded its ${String(CURATED_PLUGIN_GLOBAL_REFRESH_BUDGET_MS)}ms budget`,
    );
  }
  return remaining;
}

async function boundNextCatalogStatement(
  db: CatalogDb,
  deadline: number,
): Promise<void> {
  const remaining = remainingGlobalRefreshBudget(deadline);
  await db.$queryRaw(
    Prisma.sql`SELECT set_config('statement_timeout', ${String(remaining)}, true)`,
  );
}

/** Columns a skill file row needs for its effective digest. */
export const SKILL_FILE_DIGEST_SELECT = {
  path: true,
  contentHash: true,
  size: true,
  referenceFile: { select: { contentHash: true, size: true } },
} satisfies Prisma.CuratedSkillFileSelect;

export interface SkillFileDigestSource {
  path: string;
  /** Inline rows only; null on mounted rows. */
  contentHash: string | null;
  /** Inline rows only; null on mounted rows. */
  size: number | null;
  /** Mounted rows only; null on inline rows. */
  referenceFile: { contentHash: string; size: number } | null;
}

export interface SkillFileDigest {
  sha256: string;
  size: number;
}

/**
 * Resolves the effective digest of one skill file row. Mounted rows report
 * the reference file's digest; inline rows report their own.
 */
export function resolveSkillFileDigest(
  file: SkillFileDigestSource,
): SkillFileDigest {
  if (file.referenceFile !== null) {
    return {
      sha256: file.referenceFile.contentHash,
      size: file.referenceFile.size,
    };
  }
  if (file.contentHash === null || file.size === null) {
    // Only reachable if the SQL CHECK on curated_skill_files was bypassed.
    throw new PluginCatalogAdminServiceError(
      500,
      `Curated skill file "${file.path}" has neither inline content metadata nor a reference file`,
    );
  }
  return { sha256: file.contentHash, size: file.size };
}

/** Skill hash over the full file manifest (inline + mounted digests). */
export function computeCuratedSkillHash(
  files: ReadonlyArray<SkillFileDigestSource>,
): string {
  return computeSkillContentHash(
    files.map((file) => ({
      path: file.path,
      sha256: resolveSkillFileDigest(file).sha256,
    })),
  );
}

/** Columns a plugin row needs for its content hash. */
export const PLUGIN_HASH_SELECT = {
  key: true,
  name: true,
  shortDescription: true,
  categories: true,
  version: true,
  authorName: true,
  authorUrl: true,
  logoUrl: true,
  docsUrl: true,
  skills: {
    select: {
      curatedSkill: { select: { key: true, contentHash: true, active: true } },
    },
  },
  mcpServers: { select: { curatedMcpServer: { select: { key: true } } } },
} satisfies Prisma.CuratedPluginSelect;

export interface PluginHashSource {
  key: string;
  name: string;
  shortDescription: string;
  categories: string[];
  version: string | null;
  authorName: string | null;
  authorUrl: string | null;
  logoUrl: string | null;
  docsUrl: string | null;
  skills: ReadonlyArray<{
    curatedSkill: { key: string; contentHash: string; active: boolean };
  }>;
  mcpServers: ReadonlyArray<{ curatedMcpServer: { key: string } }>;
}

/**
 * Plugin hash over the plugin's own identity metadata (including the
 * `authorName`/`docsUrl` pair that is materialized into the desktop-side
 * per-plugin `plugin.json`) plus its linked MCP server keys and its
 * **active** linked skills. Inactive skills may stay linked for authoring
 * convenience but are invisible to the catalog, so they must not contribute
 * to the hash.
 */
export function computeCuratedPluginHash(source: PluginHashSource): string {
  return computePluginContentHash({
    key: source.key,
    name: source.name,
    shortDescription: source.shortDescription,
    category: source.categories[0] ?? 'other',
    version: source.version ?? null,
    authorName: source.authorName ?? null,
    authorUrl: source.authorUrl ?? null,
    logoUrl: source.logoUrl ?? null,
    docsUrl: source.docsUrl ?? null,
    mcpServerKeys: source.mcpServers.map((link) => link.curatedMcpServer.key),
    skills: source.skills
      .filter((link) => link.curatedSkill.active)
      .map((link) => ({
        key: link.curatedSkill.key,
        contentHash: link.curatedSkill.contentHash,
      })),
  });
}

function uniqueIds(ids: ReadonlyArray<number>): number[] {
  return [...new Set(ids)].sort((left, right) => left - right);
}

async function lockCuratedPluginRows(
  db: CatalogDb,
  pluginIds: ReadonlyArray<number>,
): Promise<void> {
  const ids = uniqueIds(pluginIds);
  if (ids.length === 0) return;
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM curated_plugins WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
  );
}

/**
 * Locks every active projection plus explicitly changing rows in global id
 * order. Callers that mutate a plugin directly use this before their update;
 * cascades use it before deriving any hash or tree.
 */
export async function lockCuratedPluginProjectionCatalog(
  db: CatalogDb,
  changedIds: ReadonlyArray<number> = [],
  options: { deadline?: number } = {},
): Promise<number[]> {
  const deadline =
    options.deadline ?? createCuratedPluginGlobalRefreshDeadline();
  // Row locks cannot cover an active plugin that another transaction has not
  // committed yet. This transaction-scoped advisory lock serializes the
  // catalog membership snapshot itself, including concurrent inserts.
  await boundNextCatalogStatement(db, deadline);
  // Wrap the void-returning lock function so Prisma deserializes a supported
  // boolean column instead of failing on PostgreSQL's `void` type.
  await db.$queryRaw(
    Prisma.sql`SELECT true AS locked FROM (SELECT pg_advisory_xact_lock(1380275038)) AS catalog_lock`,
  );
  await boundNextCatalogStatement(db, deadline);
  const runtimeVisibleIds = (
    await db.curatedPlugin.findMany({
      where: curatedPluginProjectionCatalogWhere(),
      select: { id: true },
      orderBy: { id: 'asc' },
    })
  ).map((plugin) => plugin.id);
  const projectionIds = uniqueIds([...changedIds, ...runtimeVisibleIds]);
  await boundNextCatalogStatement(db, deadline);
  await lockCuratedPluginRows(db, projectionIds);
  return projectionIds;
}

/**
 * Recomputes and persists the file-derived skill columns for each given
 * skill: `contentHash` plus the effective SKILL.md `user-invocable` flag
 * (REG-2832). Both are pure functions of the file set, so every cascade that
 * refreshes one must refresh the other or the persisted flag goes stale.
 */
export async function recomputeCuratedSkillHashes(
  db: CatalogDb,
  skillIds: ReadonlyArray<number>,
): Promise<void> {
  for (const id of uniqueIds(skillIds)) {
    // Reference-file cascades reach here after changing a shared dependency.
    // Lock before reading the mounted file set so concurrent reference edits
    // cannot each derive a partial revision and let the later waiter persist
    // a stale skill hash. Direct skill edits already hold this row lock via
    // their update; reacquiring it in the same transaction is harmless.
    await db.$queryRaw(
      Prisma.sql`SELECT id FROM curated_skills WHERE id = ${id} FOR UPDATE`,
    );
    const files = await db.curatedSkillFile.findMany({
      where: { curatedSkillId: id },
      select: SKILL_FILE_DIGEST_SELECT,
    });
    // Fetched separately so the digest query keeps excluding file bodies.
    const document = await db.curatedSkillFile.findFirst({
      where: { curatedSkillId: id, path: SKILL_DOCUMENT_PATH },
      select: { content: true, referenceFile: { select: { content: true } } },
    });
    const body = document?.referenceFile?.content ?? document?.content ?? '';
    await db.curatedSkill.update({
      where: { id },
      data: {
        contentHash: computeCuratedSkillHash(files),
        userInvocable: isRawSkillUserInvocable(body),
      },
    });
  }
}

/** Recomputes and persists `contentHash` for each given plugin. */
export async function recomputeCuratedPluginHashes(
  db: CatalogDb,
  pluginIds: ReadonlyArray<number>,
  options: {
    refreshDependentProjections?: boolean;
    /** Absolute transaction-wide deadline; never renewed by this helper. */
    deadline?: number;
    globalRefreshBudgetMs?: number;
  } = {},
): Promise<void> {
  const changedIds = uniqueIds(pluginIds);
  const globalDeadline =
    options.refreshDependentProjections === true
      ? (options.deadline ??
        createCuratedPluginGlobalRefreshDeadline(
          options.globalRefreshBudgetMs ??
            CURATED_PLUGIN_GLOBAL_REFRESH_BUDGET_MS,
        ))
      : undefined;
  const projectionIds =
    options.refreshDependentProjections === true
      ? await lockCuratedPluginProjectionCatalog(db, changedIds, {
          deadline: globalDeadline,
        })
      : changedIds;
  if (options.refreshDependentProjections !== true) {
    await lockCuratedPluginRows(db, changedIds);
  }
  for (const id of changedIds) {
    const plugin = await db.curatedPlugin.findUnique({
      where: { id },
      select: PLUGIN_HASH_SELECT,
    });
    if (!plugin) continue;
    await db.curatedPlugin.update({
      where: { id },
      data: { contentHash: computeCuratedPluginHash(plugin) },
    });
  }
  // Load the catalog once for the whole refresh. Each plugin still loads its
  // own source tree, but no longer re-reads the complete active catalog inside
  // the loop (which made a global refresh quadratic in catalog size).
  if (globalDeadline !== undefined) {
    await boundNextCatalogStatement(db, globalDeadline);
  }
  const catalogFence =
    globalDeadline === undefined
      ? undefined
      : await loadCuratedPluginProjectionCatalogRefreshFence(db);
  const qualifiedReferenceCatalog =
    await loadCuratedPluginQualifiedReferenceCatalog(db);
  if (globalDeadline !== undefined) {
    remainingGlobalRefreshBudget(globalDeadline);
  }
  for (const id of projectionIds) {
    if (globalDeadline !== undefined) {
      await boundNextCatalogStatement(db, globalDeadline);
    }
    await materializeCuratedPluginTreesInDb(db, id, qualifiedReferenceCatalog);
    if (globalDeadline !== undefined) {
      remainingGlobalRefreshBudget(globalDeadline);
    }
  }
  if (globalDeadline !== undefined) {
    await boundNextCatalogStatement(db, globalDeadline);
    await saveCuratedPluginProjectionCatalogHash(
      db,
      qualifiedReferenceCatalog.catalogHash,
      catalogFence!,
    );
    remainingGlobalRefreshBudget(globalDeadline);
  }
}

/** Refreshes trees whose cross-plugin invocation map changed without a hash change. */
export async function refreshActiveCuratedPluginTreeProjections(
  db: CatalogDb,
  options: {
    /** Absolute transaction-wide deadline; never renewed by this helper. */
    deadline?: number;
    globalRefreshBudgetMs?: number;
  } = {},
): Promise<void> {
  const deadline =
    options.deadline ??
    createCuratedPluginGlobalRefreshDeadline(
      options.globalRefreshBudgetMs ?? CURATED_PLUGIN_GLOBAL_REFRESH_BUDGET_MS,
    );
  const projectionIds = await lockCuratedPluginProjectionCatalog(db, [], {
    deadline,
  });
  await boundNextCatalogStatement(db, deadline);
  const catalogFence = await loadCuratedPluginProjectionCatalogRefreshFence(db);
  const qualifiedReferenceCatalog =
    await loadCuratedPluginQualifiedReferenceCatalog(db);
  remainingGlobalRefreshBudget(deadline);
  for (const id of projectionIds) {
    await boundNextCatalogStatement(db, deadline);
    await materializeCuratedPluginTreesInDb(db, id, qualifiedReferenceCatalog);
    remainingGlobalRefreshBudget(deadline);
  }
  await boundNextCatalogStatement(db, deadline);
  await saveCuratedPluginProjectionCatalogHash(
    db,
    qualifiedReferenceCatalog.catalogHash,
    catalogFence,
  );
  remainingGlobalRefreshBudget(deadline);
}

/** Recomputes every plugin that bundles any of the given skills. */
export async function recomputePluginHashesForSkills(
  db: CatalogDb,
  skillIds: ReadonlyArray<number>,
  options: {
    refreshDependentProjections?: boolean;
    deadline?: number;
  } = {},
): Promise<void> {
  if (skillIds.length === 0) return;
  const links = await db.curatedPluginSkill.findMany({
    where: { curatedSkillId: { in: uniqueIds(skillIds) } },
    select: { curatedPluginId: true },
  });
  await recomputeCuratedPluginHashes(
    db,
    links.map((link) => link.curatedPluginId),
    options,
  );
}

/**
 * Full cascade for a reference-file content change: every skill that mounts
 * the file, then every plugin that bundles those skills.
 */
export async function cascadeReferenceFileContentChange(
  db: CatalogDb,
  referenceFileId: number,
  options: { deadline?: number } = {},
): Promise<void> {
  const rows = await db.curatedSkillFile.findMany({
    where: { referenceFileId },
    select: { curatedSkillId: true, path: true },
  });
  const skillIds = uniqueIds(rows.map((row) => row.curatedSkillId));
  if (skillIds.length === 0) return;
  await recomputeCuratedSkillHashes(db, skillIds);
  await recomputePluginHashesForSkills(db, skillIds, {
    // Updating any mounted file changes the parent skill revision. The
    // database invalidation generation cannot safely remain unpublished, even
    // when the SKILL.md invocation identity itself is unchanged.
    refreshDependentProjections: true,
    deadline: options.deadline,
  });
}
