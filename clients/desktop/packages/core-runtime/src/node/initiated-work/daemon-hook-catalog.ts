import { access, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { normalizeGitHubRepoRef } from '@canopy/protocol';
import { listedPluginName, samePluginName } from '@canopy/protocol/plugins';
import type {
  CoreHookInstalledCatalogSummary,
  CoreHookInstalledMarketplaceSummary,
  CoreHookInstalledSkillSummary,
} from '@canopy/protocol/canopy-core';
import { validateId } from '../identifiers';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates a logical skill source ID (e.g. `github:owner:repo`, `local:...`,
 * `builtin:...`). Colons are valid and expected; path separators, traversal
 * segments, and control characters are rejected.
 */
function isSafeSkillSourceId(sourceId: string): boolean {
  if (sourceId.length === 0 || sourceId.length > 256) return false;
  if (sourceId === '.' || sourceId === '..') return false;
  if (sourceId.includes('/') || sourceId.includes('\\')) return false;
  if (sourceId.includes('..')) return false;
  for (let index = 0; index < sourceId.length; index++) {
    if (sourceId.charCodeAt(index) < 32) return false;
  }
  return true;
}

/**
 * Converts a logical skill source ID into its Windows percent-encoded on-disk
 * directory segment, matching `getSkillSourceDirectoryName` on `win32`.
 */
function encodeWindowsSkillSourceDirectoryName(sourceId: string): string {
  const escaped = Array.from(sourceId, (character) => {
    const codePoint = character.charCodeAt(0);
    return codePoint < 32 || '%<>:"/\\|?*'.includes(character)
      ? `%${codePoint.toString(16).toUpperCase().padStart(2, '0')}`
      : character;
  }).join('');
  return escaped.replace(/[. ]+$/, (value) =>
    Array.from(
      value,
      (character) =>
        `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    ).join(''),
  );
}

async function skillDirectoryExists(
  skillsRoot: string,
  sourceId: string,
  skillName: string,
): Promise<boolean> {
  const directDir = join(skillsRoot, sourceId, skillName);
  if (
    isContainedInside(skillsRoot, directDir) &&
    (await pathExists(directDir))
  ) {
    return true;
  }
  const encodedSourceId = encodeWindowsSkillSourceDirectoryName(sourceId);
  if (encodedSourceId === sourceId) return false;
  const encodedDir = join(skillsRoot, encodedSourceId, skillName);
  return (
    isContainedInside(skillsRoot, encodedDir) && (await pathExists(encodedDir))
  );
}

function isContainedInside(rootDir: string, candidate: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function parseGitHubRepoFromUrl(sourceUrl: string): string | undefined {
  const trimmed = sourceUrl.trim();
  if (!trimmed) return undefined;
  const sshMatch = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(
    trimmed,
  );
  if (sshMatch) {
    try {
      return normalizeGitHubRepoRef(`${sshMatch[1]}/${sshMatch[2]}`);
    } catch {
      return undefined;
    }
  }
  const httpsMatch =
    /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/?#]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(
      trimmed,
    );
  if (httpsMatch) {
    try {
      return normalizeGitHubRepoRef(`${httpsMatch[1]}/${httpsMatch[2]}`);
    } catch {
      return undefined;
    }
  }
  try {
    return normalizeGitHubRepoRef(trimmed);
  } catch {
    return undefined;
  }
}

/**
 * Read-only summary of installed skills and marketplaces under `dataRoot`.
 * Used when `core.initiatedWork.hookRun.inspectChatPluginDependencies` is
 * called without an explicit `installedCatalog` snapshot; never writes.
 */
export async function readDaemonHookDiskCatalogSummary(
  dataRoot: string,
): Promise<CoreHookInstalledCatalogSummary> {
  const skills: CoreHookInstalledSkillSummary[] = [];
  const marketplaces: CoreHookInstalledMarketplaceSummary[] = [];

  try {
    const skillsRoot = join(dataRoot, 'skills');
    const lockRaw = await readFile(
      join(skillsRoot, 'skills-lock.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(lockRaw);
    if (isRecord(parsed) && parsed.version === 2 && isRecord(parsed.skills)) {
      for (const [key, entry] of Object.entries(parsed.skills)) {
        if (skills.length >= 1_000 || !isRecord(entry)) continue;
        const lastSlash = key.lastIndexOf('/');
        if (lastSlash <= 0 || lastSlash === key.length - 1) continue;
        const sourceId = key.slice(0, lastSlash);
        const skillName = key.slice(lastSlash + 1);
        if (!isSafeSkillSourceId(sourceId)) continue;
        try {
          validateId(skillName, 'skillName');
        } catch {
          continue;
        }
        if (!(await skillDirectoryExists(skillsRoot, sourceId, skillName))) {
          continue;
        }
        let shareableSource: CoreHookInstalledSkillSummary['shareableSource'];
        if (typeof entry.source === 'string') {
          const repo = parseGitHubRepoFromUrl(entry.source);
          if (repo) {
            shareableSource = { type: 'github', repo };
          }
        }
        skills.push({
          name: skillName,
          sourceId,
          ...(shareableSource ? { shareableSource } : {}),
        });
      }
    }
  } catch {
    // Missing or unreadable lock file yields no disk skills.
  }

  try {
    const cacheRaw = await readFile(
      join(dataRoot, 'plugins-cache.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(cacheRaw);
    if (isRecord(parsed) && Array.isArray(parsed.marketplaces)) {
      for (const entry of parsed.marketplaces) {
        if (marketplaces.length >= 200 || !isRecord(entry)) continue;
        if (
          typeof entry.id !== 'string' ||
          typeof entry.sourceUrl !== 'string'
        ) {
          continue;
        }
        const plugins: CoreHookInstalledMarketplaceSummary['plugins'] = [];
        // The same rows again under a differing listed name, which a share
        // names a plugin by (CAN-10032); appended last, so the cap drops
        // these first.
        const listed: CoreHookInstalledMarketplaceSummary['plugins'] = [];
        if (Array.isArray(entry.plugins)) {
          for (const plugin of entry.plugins) {
            if (plugins.length >= 500 || !isRecord(plugin)) continue;
            if (typeof plugin.name !== 'string') continue;
            const cachePath =
              typeof plugin.cachePath === 'string'
                ? plugin.cachePath
                : undefined;
            const cacheExists =
              cachePath !== undefined ? await pathExists(cachePath) : undefined;
            const facets = isRecord(plugin.facets) ? plugin.facets : undefined;
            const codexFacet =
              facets && isRecord(facets.codex) ? facets.codex : undefined;
            const row = {
              name: plugin.name,
              ...(plugin.externalSource !== undefined
                ? { externalSource: Boolean(plugin.externalSource) }
                : {}),
              ...(cacheExists !== undefined ? { cacheExists } : {}),
              ...(codexFacet !== undefined ? { hasCodexFacet: true } : {}),
              ...(codexFacet?.provider === 'codex' &&
              codexFacet.mode === 'native'
                ? { hasNativeCodexFacet: true }
                : {}),
            };
            plugins.push(row);
            const listedName = listedPluginName({
              name: plugin.name,
              provenance: plugin.provenance,
              facets: plugin.facets,
            }).trim();
            if (
              listedName.length > 0 &&
              !samePluginName(listedName, plugin.name)
            )
              listed.push({ ...row, name: listedName });
          }
        }
        plugins.push(...listed.slice(0, Math.max(0, 500 - plugins.length)));
        marketplaces.push({
          id: entry.id,
          ...(entry.builtIn === true ? { builtIn: true } : {}),
          sourceUrl: entry.sourceUrl,
          plugins,
        });
      }
    }
  } catch {
    // Missing or unreadable plugins cache yields no disk marketplaces.
  }

  return { skills, marketplaces };
}
