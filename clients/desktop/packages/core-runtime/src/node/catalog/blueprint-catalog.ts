import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  SHARED_WORKSPACE_TEMPLATE_API_VERSION,
  isWorkspaceTemplateContentHash,
  validateSharedWorkspaceTemplateDocument,
  type CuratedBlueprintCatalogItem,
  type CuratedBlueprintCatalogResponse,
  type PipelinePackageEnvironmentRequirement,
} from '@canopy/protocol';
import type {
  CatalogBlueprintEntry,
  CatalogBlueprintListParams,
  CatalogBlueprintListResult,
} from '@canopy/protocol/canopy-core';

export const CORE_BLUEPRINT_CATALOG_MAX_AGE_MS = 24 * 60 * 60_000;
export const CORE_BLUEPRINT_CATALOG_CACHE_FILE = 'blueprint-catalog-cache.json';

const CACHE_SCHEMA_VERSION = 1;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface BlueprintCatalogCache {
  cacheSchemaVersion: 1;
  apiVersion: number;
  fetchedAt: string;
  blueprints: CatalogBlueprintEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRequirementKind(
  value: unknown,
): value is PipelinePackageEnvironmentRequirement['kind'] {
  return (
    value === 'connector' ||
    value === 'mcp' ||
    value === 'model' ||
    value === 'command' ||
    value === 'runtime'
  );
}

function normalizeRequirements(
  value: unknown,
): PipelinePackageEnvironmentRequirement[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const requirements: PipelinePackageEnvironmentRequirement[] = [];
  for (const requirement of value) {
    if (
      !isRecord(requirement) ||
      typeof requirement.id !== 'string' ||
      !isRequirementKind(requirement.kind) ||
      typeof requirement.displayName !== 'string' ||
      typeof requirement.required !== 'boolean' ||
      typeof requirement.setupHint !== 'string' ||
      !Array.isArray(requirement.affectedSteps)
    ) {
      return undefined;
    }
    const affectedSteps: Array<{ jobId: string; stepId: string }> = [];
    for (const step of requirement.affectedSteps) {
      if (
        !isRecord(step) ||
        typeof step.jobId !== 'string' ||
        typeof step.stepId !== 'string'
      ) {
        return undefined;
      }
      affectedSteps.push({ jobId: step.jobId, stepId: step.stepId });
    }
    requirements.push({
      id: requirement.id,
      kind: requirement.kind,
      displayName: requirement.displayName,
      required: requirement.required,
      affectedSteps,
      setupHint: requirement.setupHint,
    });
  }
  return requirements;
}

function normalizeCatalogItem(
  value: unknown,
): CuratedBlueprintCatalogItem | null {
  if (
    !isRecord(value) ||
    typeof value.externalId !== 'string' ||
    !UUID_PATTERN.test(value.externalId) ||
    !isWorkspaceTemplateContentHash(value.contentHash) ||
    typeof value.name !== 'string' ||
    value.name.trim().length === 0 ||
    typeof value.description !== 'string' ||
    (value.color !== undefined && typeof value.color !== 'string')
  ) {
    return null;
  }
  return {
    externalId: value.externalId.toLowerCase(),
    contentHash: value.contentHash,
    name: value.name.trim(),
    description: value.description.trim(),
    ...(value.color === undefined ? {} : { color: value.color }),
  };
}

function normalizeCatalogResponse(
  value: unknown,
): CuratedBlueprintCatalogResponse | null {
  if (!isRecord(value) || !Array.isArray(value.blueprints)) return null;
  const blueprints: CuratedBlueprintCatalogItem[] = [];
  for (const item of value.blueprints) {
    const normalized = normalizeCatalogItem(item);
    if (!normalized) return null;
    blueprints.push(normalized);
  }
  return { blueprints };
}

function normalizeCachedBlueprint(
  value: unknown,
): CatalogBlueprintEntry | null {
  if (
    !isRecord(value) ||
    typeof value.externalId !== 'string' ||
    !UUID_PATTERN.test(value.externalId) ||
    !isWorkspaceTemplateContentHash(value.contentHash)
  ) {
    return null;
  }
  const parsed = validateSharedWorkspaceTemplateDocument(value.document);
  if (!parsed.ok) return null;
  const requirements = normalizeRequirements(value.requirements);
  return {
    externalId: value.externalId.toLowerCase(),
    contentHash: value.contentHash,
    document: parsed.document,
    ...(requirements === undefined ? {} : { requirements }),
  };
}

function normalizeFetchedBlueprintDocument(
  item: CuratedBlueprintCatalogItem,
  value: unknown,
): CatalogBlueprintEntry | null {
  if (
    !isRecord(value) ||
    value.externalId !== item.externalId ||
    value.contentHash !== item.contentHash
  ) {
    return null;
  }
  const parsed = validateSharedWorkspaceTemplateDocument(value.template);
  if (!parsed.ok) return null;
  const packageSummaries = [
    ...(isRecord(value.package) ? [value.package] : []),
    ...(Array.isArray(value.skillPackages)
      ? value.skillPackages.flatMap((entry) =>
          isRecord(entry) && isRecord(entry.package) ? [entry.package] : [],
        )
      : []),
  ];
  const requirements = Array.from(
    new Map(
      packageSummaries
        .flatMap(
          (summary) =>
            normalizeRequirements(summary.environmentRequirements) ?? [],
        )
        .map((requirement) => [
          `${requirement.kind}:${requirement.id}`,
          requirement,
        ]),
    ).values(),
  );
  return {
    externalId: item.externalId,
    contentHash: item.contentHash,
    document: parsed.document,
    ...(packageSummaries.length === 0 ? {} : { requirements }),
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

export interface CoreBlueprintCatalogOptions {
  readonly dataRoot: string;
  /** Fetch the raw curated blueprint index JSON from public cloud, or return null if unavailable. */
  readonly fetchRawCatalog: () => Promise<unknown>;
  /** Fetch a single public blueprint workspace template document JSON, or return null if unavailable. */
  readonly fetchRawBlueprintDocument: (
    item: CuratedBlueprintCatalogItem,
  ) => Promise<unknown>;
  readonly maxAgeMs?: number;
  readonly now?: () => Date;
}

export interface CoreBlueprintCatalogService {
  list(
    params?: Pick<CatalogBlueprintListParams, 'allowStaleCache'>,
  ): Promise<CatalogBlueprintListResult>;
  refresh(): Promise<CatalogBlueprintListResult>;
}

/**
 * Pure Node curated Cowork blueprint catalog cache and public fetcher for
 * core-daemon (CAN-9199 S38).
 *
 * Reads and writes `<dataRoot>/blueprint-catalog-cache.json` with a 24-hour
 * TTL, retaining the last valid catalog offline and keeping an authoritative
 * in-memory snapshot if the data directory is read-only. Refuses symlinks at
 * the cache path on both reads and writes.
 */
export function createCoreBlueprintCatalogService(
  options: CoreBlueprintCatalogOptions,
): CoreBlueprintCatalogService {
  const cachePath = join(options.dataRoot, CORE_BLUEPRINT_CATALOG_CACHE_FILE);
  const maxAgeMs = options.maxAgeMs ?? CORE_BLUEPRINT_CATALOG_MAX_AGE_MS;
  const nowFn = options.now ?? ((): Date => new Date());

  // A successful refresh remains authoritative for this process even when a
  // read-only data directory prevents the best-effort disk cache from updating.
  let lastSuccessfulRefresh: BlueprintCatalogCache | null = null;

  const readCache = async (): Promise<BlueprintCatalogCache | null> => {
    try {
      const entryStats = await lstat(cachePath);
      if (entryStats.isSymbolicLink() || !entryStats.isFile()) {
        return null;
      }
      const handle = await open(
        cachePath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      let raw: string;
      try {
        raw = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
      const value: unknown = JSON.parse(raw);
      if (
        !isRecord(value) ||
        value.cacheSchemaVersion !== CACHE_SCHEMA_VERSION ||
        value.apiVersion !== SHARED_WORKSPACE_TEMPLATE_API_VERSION ||
        typeof value.fetchedAt !== 'string' ||
        !Array.isArray(value.blueprints)
      ) {
        return null;
      }
      const blueprints: CatalogBlueprintEntry[] = [];
      for (const item of value.blueprints) {
        const normalized = normalizeCachedBlueprint(item);
        if (!normalized) return null;
        blueprints.push(normalized);
      }
      return {
        cacheSchemaVersion: 1,
        apiVersion: SHARED_WORKSPACE_TEMPLATE_API_VERSION,
        fetchedAt: value.fetchedAt,
        blueprints,
      };
    } catch {
      return null;
    }
  };

  const writeCache = async (
    blueprints: CatalogBlueprintEntry[],
    fetchedAt: string,
  ): Promise<void> => {
    try {
      const existing = await lstat(cachePath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error('Refusing to overwrite non-regular blueprint cache');
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    const dir = dirname(cachePath);
    await mkdir(dir, { recursive: true });
    const payload = JSON.stringify(
      {
        cacheSchemaVersion: 1,
        apiVersion: SHARED_WORKSPACE_TEMPLATE_API_VERSION,
        fetchedAt,
        blueprints,
      } satisfies BlueprintCatalogCache,
      null,
      2,
    );
    const tempPath = join(
      dir,
      `.${CORE_BLUEPRINT_CATALOG_CACHE_FILE}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tempPath, cachePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  };

  const cacheIsFresh = (
    cache: BlueprintCatalogCache,
    nowMs: number,
  ): boolean => {
    const fetchedAt = Date.parse(cache.fetchedAt);
    return Number.isFinite(fetchedAt) && nowMs - fetchedAt <= maxAgeMs;
  };

  const refreshInternal = async (
    now: Date,
  ): Promise<CatalogBlueprintEntry[] | null> => {
    try {
      const rawCatalog = await options.fetchRawCatalog();
      const catalog = normalizeCatalogResponse(rawCatalog);
      if (!catalog) return null;
      const blueprints: CatalogBlueprintEntry[] = [];
      for (const item of catalog.blueprints) {
        const rawDoc = await options.fetchRawBlueprintDocument(item);
        const fetched = normalizeFetchedBlueprintDocument(item, rawDoc);
        if (!fetched) return null;
        blueprints.push(fetched);
      }
      const refreshSnapshot: BlueprintCatalogCache = {
        cacheSchemaVersion: CACHE_SCHEMA_VERSION,
        apiVersion: SHARED_WORKSPACE_TEMPLATE_API_VERSION,
        fetchedAt: now.toISOString(),
        blueprints,
      };
      try {
        await writeCache(blueprints, refreshSnapshot.fetchedAt);
        lastSuccessfulRefresh = null;
      } catch {
        // A read-only cache must not hide successfully fetched data.
        lastSuccessfulRefresh = refreshSnapshot;
      }
      return blueprints;
    } catch {
      return null;
    }
  };

  return {
    async list(
      params?: Pick<CatalogBlueprintListParams, 'allowStaleCache'>,
    ): Promise<CatalogBlueprintListResult> {
      const now = nowFn();
      const allowStale = params?.allowStaleCache === true;
      if (
        lastSuccessfulRefresh &&
        (allowStale || cacheIsFresh(lastSuccessfulRefresh, now.getTime()))
      ) {
        return {
          blueprints: lastSuccessfulRefresh.blueprints,
          available: true,
        };
      }
      const cache = await readCache();
      if (cache && (allowStale || cacheIsFresh(cache, now.getTime()))) {
        return { blueprints: cache.blueprints, available: true };
      }
      const refreshed = await refreshInternal(now);
      if (refreshed !== null) {
        return { blueprints: refreshed, available: true };
      }
      // A stale-but-readable cache still beats an empty picker: serve it, and
      // do not claim the catalog is unavailable when we have something to show.
      // An unwritten in-memory refresh is newer than the disk snapshot it
      // replaced, even after its TTL expires.
      const fallback = lastSuccessfulRefresh ?? cache;
      return fallback
        ? {
            blueprints: fallback.blueprints,
            available: true,
            staleFallback: true,
          }
        : { blueprints: [], available: false };
    },

    async refresh(): Promise<CatalogBlueprintListResult> {
      const blueprints = await refreshInternal(nowFn());
      return {
        blueprints: blueprints ?? [],
        available: blueprints !== null,
      };
    },
  };
}
