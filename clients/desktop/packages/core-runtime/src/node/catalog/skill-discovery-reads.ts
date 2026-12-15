import { isUtf8 } from 'node:buffer';
import {
  CatalogSkillDiscoverResultSchema,
  type CatalogSkillDiscoverResult,
} from '@canopy/protocol/canopy-core';
import {
  installedSkillNames,
  type SkillStoreListOptions,
  skillFrontmatter,
  SkillStoreReadRefusedError,
  SKILL_STORE_MAX_FILE_BYTES,
} from './skill-store-reads';

type ReadPublic = (url: string, maxBytes: number) => Promise<Buffer | null>;

function decline(): never {
  throw new SkillStoreReadRefusedError('read_failed');
}

// Follow the desktop source parser for ordinary GitHub references. Anything
// ambiguous, private, incomplete or beyond this read budget goes to main.
export async function discoverSkills(
  store: SkillStoreListOptions,
  input: string,
  get: ReadPublic,
): Promise<CatalogSkillDiscoverResult> {
  const ref = input.trim();
  if (
    !/^https?:\/\//i.test(ref) &&
    (/\/tree\//i.test(ref) || ref.endsWith('/') || ref.endsWith('.git'))
  )
    return decline();
  const match =
    /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([\w-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([\w.-]+)(?:\/(.+?))?)?\/?$/i.exec(
      ref,
    );
  if (
    !match ||
    !match[2] ||
    /^\.+$/.test(match[2]) ||
    /^\.+$/.test(match[3] ?? '')
  )
    return decline();
  const source = match[1] + '/' + match[2];
  const sourceId = 'github:' + source.replace('/', ':');
  const installed = await installedSkillNames(store, sourceId);
  for (const branch of match[3] ? [match[3]] : ['main', 'master']) {
    const bytes = await get(
      'https://api.github.com/repos/' +
        source +
        '/git/trees/' +
        branch +
        '?recursive=1',
      8388608,
    );
    if (!bytes) continue;
    const tree: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      !tree ||
      typeof tree !== 'object' ||
      !('tree' in tree) ||
      !Array.isArray(tree.tree) ||
      ('truncated' in tree && tree.truncated)
    )
      return decline();
    const seen = new Set<string>();
    const skills: CatalogSkillDiscoverResult['skills'] = [];
    let hasMarketplace = false;
    let count = 0;
    const entries: unknown[] = tree.tree;
    for (const entry of entries) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        !('type' in entry) ||
        entry.type !== 'blob' ||
        !('path' in entry) ||
        typeof entry.path !== 'string'
      )
        continue;
      const path: string = entry.path;
      if (/(^|\/)\.claude-plugin\/marketplace\.json$/.test(path))
        hasMarketplace = true;
      if (
        !/(^|\/)SKILL\.md$/.test(path) ||
        (match[4] && !path.startsWith(match[4] + '/'))
      )
        continue;
      const parts = path.split('/');
      if (
        ++count > 128 ||
        parts.some(
          (part) =>
            !part || part === '.' || part === '..' || /[?#%\\]/.test(part),
        )
      )
        return decline();
      const raw = await get(
        'https://raw.githubusercontent.com/' +
          source +
          '/' +
          branch +
          '/' +
          parts.map(encodeURIComponent).join('/'),
        SKILL_STORE_MAX_FILE_BYTES,
      );
      if (!raw || !isUtf8(raw)) return decline();
      const { name, description, metadata } = skillFrontmatter(
        raw.toString('utf8'),
      );
      if (
        typeof name !== 'string' ||
        !name ||
        typeof description !== 'string' ||
        !description ||
        seen.has(name)
      )
        continue;
      if (
        metadata &&
        typeof metadata === 'object' &&
        'internal' in metadata &&
        metadata.internal === true
      )
        continue;
      seen.add(name);
      const local =
        name
          .toLowerCase()
          .replace(/[^a-z0-9._]+/g, '-')
          .replace(/^[.-]+|[.-]+$/g, '')
          .slice(0, 255) || 'unnamed-skill';
      if (!installed.has(local))
        skills.push({
          name,
          description: description.slice(0, 4096),
          sourcePath: parts.slice(0, -1).join('/') || '.',
        });
    }
    // A concurrent install can finish during the network round trip.
    const current = await installedSkillNames(store, sourceId);
    if (
      current.size !== installed.size ||
      [...installed].some((name) => !current.has(name))
    )
      return decline();
    // Main owns the member's safety preference and audits the full set,
    // including already installed skills. Nothing here contacts an auditor.
    const riskInfo = Object.fromEntries(
      [...seen].map((name) => [name, { level: 'unknown', socketAlerts: null }]),
    );
    return CatalogSkillDiscoverResultSchema.parse({
      source,
      skills,
      riskInfo,
      hasMarketplace,
      truncated: false,
    });
  }
  return decline();
}
