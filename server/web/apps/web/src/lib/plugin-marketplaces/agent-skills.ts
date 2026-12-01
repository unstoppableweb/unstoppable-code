import yaml from 'js-yaml';
import { isPortableCapabilityBundlePathSegment } from '@canopy/protocol/capability-bundle';
import {
  isImportableRegularFile,
  type GitHubRepositorySnapshot,
  type GitHubSubtreeFilter,
} from './github-source';
import {
  parseMarketplaceManifest,
  type ParsedMarketplaceManifest,
  type ParsedMarketplacePlugin,
} from './marketplace-manifest';
import { isMarketplaceTransportError } from './errors';
import type { GitHubMarketplaceSourceSpec } from './source-spec';
import { marketplaceSourceLabel } from './source-spec';
import { truncateUnicode } from './text-bounds';

const FRONTMATTER_MAX_BYTES = 64 * 1024;

export interface AgentSkillCandidate {
  root: string;
  manifestPath: string;
  directoryName: string;
}

interface AgentSkillMetadata {
  name: string;
  description: string;
  error: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SKILL_CONTAINER_ROOTS = [
  'skills/',
  '.agents/skills/',
  '.claude/skills/',
  '.codex/skills/',
];
const IGNORED_SKILL_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '__pycache__',
]);

/** Detect bounded skill roots from the already-fetched recursive Git tree. */
export function detectAgentSkills(
  snapshot: GitHubRepositorySnapshot,
): AgentSkillCandidate[] {
  const manifests = snapshot.entries
    .filter(
      (entry) =>
        isImportableRegularFile(entry) &&
        (entry.path === 'SKILL.md' || entry.path.endsWith('/SKILL.md')) &&
        !entry.path
          .split('/')
          .some((part) => IGNORED_SKILL_DIRECTORIES.has(part)),
    )
    .map((entry) => entry.path)
    .sort();
  const manifestSet = new Set(manifests);
  const independent = manifests.filter((path) => {
    const segments = path.split('/');
    // A root skill may coexist with explicit skill collections. Within any
    // collection, a SKILL.md marks a leaf, including its supporting examples.
    for (let index = 1; index < segments.length - 1; index += 1) {
      if (manifestSet.has(`${segments.slice(0, index).join('/')}/SKILL.md`))
        return false;
    }
    if (
      manifestSet.has('SKILL.md') &&
      ['references', 'scripts', 'assets'].includes(segments[0] ?? '')
    )
      return false;
    return true;
  });
  const conventional = independent.filter((path) => {
    if (path.split('/').length <= 2) return true;
    return SKILL_CONTAINER_ROOTS.some(
      (root) =>
        path.startsWith(root) && path.slice(root.length).split('/').length <= 5,
    );
  });
  // Match the skills CLI's bounded recursive fallback for unusual layouts.
  const selected =
    conventional.length > 0
      ? conventional
      : independent.filter((path) => path.split('/').length <= 7);
  return selected.map((manifestPath) => ({
    manifestPath,
    root:
      manifestPath === 'SKILL.md'
        ? '.'
        : manifestPath.slice(0, -'/SKILL.md'.length),
    directoryName:
      manifestPath === 'SKILL.md'
        ? snapshot.source.repo
        : (manifestPath.split('/').at(-2) ?? snapshot.source.repo),
  }));
}

function frontmatterMetadata(
  content: Buffer,
  fallbackName: string,
): Omit<AgentSkillMetadata, 'error'> {
  let markdown: string;
  try {
    markdown = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return { name: fallbackName, description: '' };
  }
  if (!markdown.startsWith('---\n') && !markdown.startsWith('---\r\n')) {
    return { name: fallbackName, description: '' };
  }
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const source = match?.[1];
  if (
    source === undefined ||
    Buffer.byteLength(source, 'utf8') > FRONTMATTER_MAX_BYTES
  ) {
    return { name: fallbackName, description: '' };
  }
  let value: unknown;
  try {
    value = yaml.load(source, { schema: yaml.JSON_SCHEMA, json: true });
  } catch {
    return { name: fallbackName, description: '' };
  }
  if (!isRecord(value)) return { name: fallbackName, description: '' };
  return {
    name: typeof value.name === 'string' ? value.name : fallbackName,
    description: typeof value.description === 'string' ? value.description : '',
  };
}

function skillSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function syntheticPluginKey(name: string): string {
  // Human-readable skill names can contain spaces. Keep their source identity
  // intact while using a stable key, without repairing unsafe path names.
  return /\s/.test(name) &&
    isPortableCapabilityBundlePathSegment(name) &&
    skillSlug(name).length > 0
    ? skillSlug(name)
    : name;
}

/** Build the normal parsed marketplace contract, retaining failures per row. */
export async function synthesizeAgentSkillsMarketplace(
  snapshot: GitHubRepositorySnapshot,
  source: GitHubMarketplaceSourceSpec,
  candidates: readonly AgentSkillCandidate[],
): Promise<ParsedMarketplaceManifest> {
  const metadata: AgentSkillMetadata[] = [];
  for (const candidate of candidates) {
    try {
      const parsed = frontmatterMetadata(
        await snapshot.readFile(candidate.manifestPath),
        candidate.directoryName,
      );
      metadata.push({ ...parsed, error: null });
    } catch (error) {
      if (isMarketplaceTransportError(error)) throw error;
      metadata.push({
        name: candidate.directoryName,
        description: '',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const selector = source.skill?.toLowerCase();
  const selectedSkills = candidates.flatMap((candidate, index) => {
    const skillMetadata = metadata[index];
    if (skillMetadata === undefined) {
      throw new Error(
        `Skill metadata is missing for "${candidate.manifestPath}"`,
      );
    }
    const name = skillMetadata.name;
    const slug = skillSlug(name);
    return selector === undefined ||
      name.toLowerCase() === selector ||
      slug === selector
      ? [{ candidate, metadata: skillMetadata }]
      : [];
  });
  if (source.skill !== undefined && selectedSkills.length !== 1) {
    throw new Error(
      selectedSkills.length === 0
        ? `Skill "${source.skill}" was not found in ${source.owner}/${source.repo}`
        : `Skill "${source.skill}" matches multiple skills in ${source.owner}/${source.repo}`,
    );
  }
  const selectedCandidates = selectedSkills.map((skill) => skill.candidate);
  const selectedMetadata = selectedSkills.map((skill) => skill.metadata);
  const manifest = parseMarketplaceManifest(
    JSON.stringify({
      name: marketplaceSourceLabel(source),
      plugins: selectedCandidates.map((candidate, index) => ({
        name: syntheticPluginKey(
          selectedMetadata[index]?.name ?? candidate.directoryName,
        ),
        description: selectedMetadata[index]?.description ?? '',
        source: candidate.root === '.' ? './' : `./${candidate.root}`,
      })),
    }),
  );
  return {
    ...manifest,
    plugins: manifest.plugins.map((plugin, index): ParsedMarketplacePlugin => {
      const candidate = selectedCandidates[index];
      return {
        ...plugin,
        name: truncateUnicode(
          selectedMetadata[index]?.name ?? plugin.name,
          128,
        ),
        ...(candidate === undefined
          ? {}
          : {
              agentSkillDirectory: candidate.directoryName,
              ...(candidate.root === '.'
                ? { agentSkillRepositoryRoot: true }
                : {}),
            }),
        validationError:
          plugin.validationError ?? selectedMetadata[index]?.error ?? null,
      };
    }),
  };
}

/**
 * Runtime-support roots a repository-root skill may carry beside SKILL.md.
 * The rest of the repository (sources, CI config, unrelated markdown) must
 * not enter the plugin bundle or frontmatter validation.
 */
const REPOSITORY_ROOT_SKILL_PREFIXES = ['references/', 'scripts/', 'assets/'];

/**
 * Subtree filter matching the projected content of a synthesized plugin, so
 * preflight, download, and every budget see the same file set the plugin
 * materializes. Undefined for plugins that ingest their subtree unfiltered.
 */
export function agentSkillSubtreeFilter(
  plugin: ParsedMarketplacePlugin,
): GitHubSubtreeFilter | undefined {
  if (plugin.agentSkillRepositoryRoot !== true) return undefined;
  return (relativePath) =>
    relativePath === 'SKILL.md' ||
    REPOSITORY_ROOT_SKILL_PREFIXES.some((prefix) =>
      relativePath.startsWith(prefix),
    );
}

/** Place a convention skill inside the normal Claude plugin tree contract. */
export function projectAgentSkillFiles(
  plugin: ParsedMarketplacePlugin,
  files: ReadonlyMap<string, Buffer>,
): Map<string, Buffer> {
  const directory = plugin.agentSkillDirectory;
  if (directory === undefined) return new Map(files);
  const filter = agentSkillSubtreeFilter(plugin);
  const projected = new Map<string, Buffer>();
  for (const [path, content] of files) {
    if (filter !== undefined && !filter(path)) continue;
    projected.set(`skills/${directory}/${path}`, content);
  }
  projected.set(
    '.claude-plugin/plugin.json',
    Buffer.from(
      `${JSON.stringify(
        {
          name: plugin.key,
          description: plugin.description,
          skills: './skills/',
        },
        null,
        2,
      )}\n`,
      'utf8',
    ),
  );
  return projected;
}
