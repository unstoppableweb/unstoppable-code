import { mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { parseHarnessCompatibility } from '@canopy/protocol/plugins';
import {
  PLUGIN_CATALOG_API_VERSION,
  isCuratedPluginContentResponse,
  isCuratedPluginListResponse,
  isCuratedSkillFilePath,
  type CuratedPluginContentResponse,
  type CuratedPluginEntry,
  type CuratedPluginListResponse,
  type CuratedPluginSkillManifest,
  type CuratedSkillFileManifestEntry,
} from '@canopy/protocol/plugin-catalog';
import { requestCanopyCloudJson } from '../canopy-cloud/client';
import { getCuratedPluginsCatalogFilePath } from '../lib/paths';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;

interface CuratedPluginCatalogCacheFile {
  cacheSchemaVersion: 1;
  apiVersion: number;
  fetchedAt: string;
  plugins: CuratedPluginEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeSkillFile(
  file: CuratedSkillFileManifestEntry,
): CuratedSkillFileManifestEntry | null {
  if (!isCuratedSkillFilePath(file.path)) return null;
  return {
    path: file.path,
    sha256: file.sha256,
    size: file.size,
  };
}

function normalizeSkillManifest(
  skill: CuratedPluginSkillManifest,
): CuratedPluginSkillManifest | null {
  const key = skill.key.trim();
  if (key.length === 0) return null;
  const files = skill.files
    .map(normalizeSkillFile)
    .filter((file): file is CuratedSkillFileManifestEntry => file !== null);
  return {
    key,
    name: skill.name.trim(),
    contentHash: skill.contentHash,
    files,
  };
}

function normalizePlugin(entry: CuratedPluginEntry): CuratedPluginEntry {
  return {
    harnessCompatibility: parseHarnessCompatibility(entry.harnessCompatibility),
    key: entry.key.trim(),
    name: entry.name.trim(),
    shortDescription: entry.shortDescription.trim(),
    ...(entry.tryNowPrompt !== undefined
      ? { tryNowPrompt: entry.tryNowPrompt }
      : {}),
    ...(entry.longDescription !== undefined
      ? { longDescription: entry.longDescription }
      : {}),
    ...(entry.logoUrl !== undefined ? { logoUrl: entry.logoUrl } : {}),
    ...(entry.version !== undefined ? { version: entry.version } : {}),
    ...(entry.authorName !== undefined ? { authorName: entry.authorName } : {}),
    ...(entry.authorUrl !== undefined ? { authorUrl: entry.authorUrl } : {}),
    ...(entry.docsUrl !== undefined ? { docsUrl: entry.docsUrl } : {}),
    categories: [...entry.categories],
    popular: entry.popular,
    ...(entry.recommended !== undefined
      ? { recommended: entry.recommended }
      : {}),
    sortOrder: entry.sortOrder,
    contentHash: entry.contentHash,
    mcpServers: [...entry.mcpServers],
    skills: entry.skills
      .map(normalizeSkillManifest)
      .filter((skill): skill is CuratedPluginSkillManifest => skill !== null),
    updatedAt: entry.updatedAt,
  };
}

export function normalizeCuratedPluginCatalogResponse(
  value: unknown,
): CuratedPluginListResponse | null {
  if (!isRecord(value) || !Array.isArray(value.plugins)) return null;

  const plugins: unknown[] = [];
  for (const entry of value.plugins) {
    if (!isRecord(entry)) {
      plugins.push(entry);
      continue;
    }

    const key = typeof entry.key === 'string' ? entry.key.trim() : entry.key;
    const name =
      typeof entry.name === 'string' ? entry.name.trim() : entry.name;
    if (key === '' || name === '') return null;

    let skills: unknown = entry.skills;
    if (Array.isArray(entry.skills)) {
      const normalizedSkills: unknown[] = [];
      for (const skill of entry.skills) {
        if (!isRecord(skill)) {
          normalizedSkills.push(skill);
          continue;
        }
        const skillKey =
          typeof skill.key === 'string' ? skill.key.trim() : skill.key;
        if (skillKey === '') return null;
        normalizedSkills.push({
          ...skill,
          key: skillKey,
          name: typeof skill.name === 'string' ? skill.name.trim() : skill.name,
        });
      }
      skills = normalizedSkills;
    }

    plugins.push({ ...entry, key, name, skills });
  }
  const normalizedValue = { ...value, plugins };
  if (
    !isCuratedPluginListResponse(normalizedValue) ||
    normalizedValue.version !== PLUGIN_CATALOG_API_VERSION
  ) {
    return null;
  }
  const normalizedPlugins = normalizedValue.plugins.map(normalizePlugin);
  return { version: PLUGIN_CATALOG_API_VERSION, plugins: normalizedPlugins };
}

async function writeCache(
  response: CuratedPluginListResponse,
  fetchedAt: string,
): Promise<void> {
  const filePath = getCuratedPluginsCatalogFilePath();
  await mkdir(dirname(filePath), { recursive: true });
  const cache: CuratedPluginCatalogCacheFile = {
    cacheSchemaVersion: 1,
    apiVersion: response.version,
    fetchedAt,
    plugins: response.plugins,
  };
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(cache, null, 2), 'utf8');
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function fetchCuratedPluginsForSync(): Promise<CuratedPluginListResponse | null> {
  const now = new Date();
  try {
    const raw = await requestCanopyCloudJson<CuratedPluginListResponse>(
      `${API_PREFIX}/plugins/curated`,
    );
    const normalized = normalizeCuratedPluginCatalogResponse(raw);
    if (!normalized) return null;
    try {
      await writeCache(normalized, now.toISOString());
    } catch {}
    return normalized;
  } catch {
    return null;
  }
}

export async function fetchCuratedPluginContent(
  key: string,
): Promise<CuratedPluginContentResponse | null> {
  try {
    const raw = await requestCanopyCloudJson<CuratedPluginContentResponse>(
      `${API_PREFIX}/plugins/curated/${encodeURIComponent(key)}/content`,
    );
    if (
      !isCuratedPluginContentResponse(raw) ||
      raw.version !== PLUGIN_CATALOG_API_VERSION
    ) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}
