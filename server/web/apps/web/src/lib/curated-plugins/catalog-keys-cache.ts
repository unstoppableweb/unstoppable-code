import { prisma } from '@/lib/prisma';
import {
  curatedPluginCatalogWhere,
  curatedSkillCatalogWhere,
} from './catalog-visibility';

export const CURATED_CATALOG_KEYS_TTL_MS = 30_000;

export interface CuratedCatalogKeys {
  readonly skillKeys: ReadonlySet<string>;
  readonly pluginKeys: ReadonlySet<string>;
}

interface CacheEntry {
  readonly expiresAt: number;
  readonly keys: Promise<CuratedCatalogKeys>;
}

const cache = new Map<string, CacheEntry>();

async function readCuratedCatalogKeys(
  brandExternalId: string,
): Promise<CuratedCatalogKeys> {
  const [skills, plugins] = await Promise.all([
    prisma.curatedSkill.findMany({
      where: curatedSkillCatalogWhere(brandExternalId),
      select: { key: true },
    }),
    prisma.curatedPlugin.findMany({
      where: curatedPluginCatalogWhere(brandExternalId),
      select: { key: true },
    }),
  ]);
  return {
    skillKeys: new Set(skills.map((row) => row.key)),
    pluginKeys: new Set(plugins.map((row) => row.key)),
  };
}

export function listCuratedCatalogKeys(
  brandExternalId: string,
  now: number = Date.now(),
): Promise<CuratedCatalogKeys> {
  return cacheEntry(brandExternalId, now).keys;
}

function cacheEntry(brandExternalId: string, now: number): CacheEntry {
  const cached = cache.get(brandExternalId);
  return cached && cached.expiresAt > now
    ? cached
    : readIntoCache(brandExternalId, now);
}

function readIntoCache(brandExternalId: string, now: number): CacheEntry {
  const keys = readCuratedCatalogKeys(brandExternalId);
  const entry = { expiresAt: now + CURATED_CATALOG_KEYS_TTL_MS, keys };
  cache.set(brandExternalId, entry);
  keys.catch((): void => {
    if (cache.get(brandExternalId) === entry) cache.delete(brandExternalId);
  });
  return entry;
}

export async function missingCuratedCatalogKeys(
  brandExternalId: string,
  wanted: {
    readonly skillKeys: readonly string[];
    readonly pluginKeys: readonly string[];
  },
  now: number = Date.now(),
): Promise<{ readonly skillKeys: string[]; readonly pluginKeys: string[] }> {
  const entry = cacheEntry(brandExternalId, now);
  const catalog = await entry.keys;
  const skillMisses = [
    ...new Set(wanted.skillKeys.filter((key) => !catalog.skillKeys.has(key))),
  ];
  const pluginMisses = [
    ...new Set(wanted.pluginKeys.filter((key) => !catalog.pluginKeys.has(key))),
  ];
  if (skillMisses.length === 0 && pluginMisses.length === 0)
    return { skillKeys: [], pluginKeys: [] };
  const [skills, plugins] = await Promise.all([
    skillMisses.length === 0
      ? []
      : prisma.curatedSkill.findMany({
          where: {
            ...curatedSkillCatalogWhere(brandExternalId),
            key: { in: skillMisses },
          },
          select: { key: true },
        }),
    pluginMisses.length === 0
      ? []
      : prisma.curatedPlugin.findMany({
          where: {
            ...curatedPluginCatalogWhere(brandExternalId),
            key: { in: pluginMisses },
          },
          select: { key: true },
        }),
  ]);
  if (
    (skills.length > 0 || plugins.length > 0) &&
    cache.get(brandExternalId) === entry
  )
    readIntoCache(brandExternalId, now);
  const found = (rows: ReadonlyArray<{ key: string }>) =>
    new Set(rows.map((row) => row.key));
  const skillsFound = found(skills);
  const pluginsFound = found(plugins);
  return {
    skillKeys: skillMisses.filter((key) => !skillsFound.has(key)),
    pluginKeys: pluginMisses.filter((key) => !pluginsFound.has(key)),
  };
}

export function invalidateCuratedCatalogKeys(): void {
  cache.clear();
}
