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

export const SKILL_DOCUMENT_PATH = 'SKILL.md';

type CatalogDb = Prisma.TransactionClient;

export const CURATED_PLUGIN_GLOBAL_REFRESH_BUDGET_MS = 4_000;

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

export const SKILL_FILE_DIGEST_SELECT = {
  path: true,
  contentHash: true,
  size: true,
  referenceFile: { select: { contentHash: true, size: true } },
} satisfies Prisma.CuratedSkillFileSelect;

export interface SkillFileDigestSource {
  path: string;
  contentHash: string | null;
  size: number | null;
  referenceFile: { contentHash: string; size: number } | null;
}

export interface SkillFileDigest {
  sha256: string;
  size: number;
}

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
    throw new PluginCatalogAdminServiceError(
      500,
      `Curated skill file "${file.path}" has neither inline content metadata nor a reference file`,
    );
  }
  return { sha256: file.contentHash, size: file.size };
}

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

export async function lockCuratedPluginProjectionCatalog(
  db: CatalogDb,
  changedIds: ReadonlyArray<number> = [],
  options: { deadline?: number } = {},
): Promise<number[]> {
  const deadline =
    options.deadline ?? createCuratedPluginGlobalRefreshDeadline();
  await boundNextCatalogStatement(db, deadline);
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

export async function recomputeCuratedSkillHashes(
  db: CatalogDb,
  skillIds: ReadonlyArray<number>,
): Promise<void> {
  for (const id of uniqueIds(skillIds)) {
    await db.$queryRaw(
      Prisma.sql`SELECT id FROM curated_skills WHERE id = ${id} FOR UPDATE`,
    );
    const files = await db.curatedSkillFile.findMany({
      where: { curatedSkillId: id },
      select: SKILL_FILE_DIGEST_SELECT,
    });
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

export async function recomputeCuratedPluginHashes(
  db: CatalogDb,
  pluginIds: ReadonlyArray<number>,
  options: {
    refreshDependentProjections?: boolean;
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

export async function refreshActiveCuratedPluginTreeProjections(
  db: CatalogDb,
  options: {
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
    refreshDependentProjections: true,
    deadline: options.deadline,
  });
}
