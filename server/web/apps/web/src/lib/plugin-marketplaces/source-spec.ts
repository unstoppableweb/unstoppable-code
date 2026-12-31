import { isPortableCapabilityBundlePathSegment } from '@canopy/protocol/capability-bundle';

export interface GitHubMarketplaceSourceSpec {
  type: 'github';
  owner: string;
  repo: string;
  ref?: string;
  skill?: string;
  plugins?: string[];
}

const MARKETPLACE_PLUGIN_ALLOWLIST_MAX = 512;

export function isValidMarketplacePluginAllowlist(
  value: unknown,
): value is string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MARKETPLACE_PLUGIN_ALLOWLIST_MAX
  ) {
    return false;
  }
  const seen = new Set<string>();
  for (const key of value) {
    if (
      typeof key !== 'string' ||
      key.length > 128 ||
      !isPortableCapabilityBundlePathSegment(key)
    ) {
      return false;
    }
    const folded = key.toLowerCase();
    if (seen.has(folded)) return false;
    seen.add(folded);
  }
  return true;
}

export interface UrlMarketplaceSourceSpec {
  type: 'url';
  url: string;
}

export type MarketplaceSourceSpec =
  | GitHubMarketplaceSourceSpec
  | UrlMarketplaceSourceSpec;

export class MarketplaceSourceSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarketplaceSourceSpecError';
  }
}

const GITHUB_PART = /^[A-Za-z0-9_.-]+$/;
const GITHUB_REF = /^[A-Za-z0-9_./-]+$/;

function githubSpec(
  owner: string,
  repoInput: string,
  refInput?: string,
): GitHubMarketplaceSourceSpec | null {
  const repo = repoInput.replace(/\.git$/i, '');
  if (
    !GITHUB_PART.test(owner) ||
    !GITHUB_PART.test(repo) ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    (refInput !== undefined &&
      (!GITHUB_REF.test(refInput) ||
        refInput.startsWith('/') ||
        refInput.endsWith('/') ||
        refInput.includes('..')))
  ) {
    return null;
  }
  return {
    type: 'github',
    owner,
    repo,
    ...(refInput === undefined ? {} : { ref: refInput }),
  };
}

function parseGitHubUrl(value: string): GitHubMarketplaceSourceSpec | null {
  const withProtocol = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  let url: URL;
  try {
    url = new URL(withProtocol);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    !['github.com', 'www.github.com'].includes(url.hostname.toLowerCase()) ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    return null;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 2 && !(parts.length >= 4 && parts[2] === 'tree')) {
    return null;
  }
  const ref = parts.length >= 4 ? parts.slice(3).join('/') : undefined;
  return githubSpec(parts[0] ?? '', parts[1] ?? '', ref);
}

export function isValidMarketplaceSkillSelector(
  value: unknown,
): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(value)
  );
}

function parseSkillsShUrl(value: string): GitHubMarketplaceSourceSpec | null {
  let url: URL;
  try {
    url = new URL(/^skills\.sh\//i.test(value) ? `https://${value}` : value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'skills.sh' ||
    url.port !== '' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  const parts = url.pathname.replace(/\/$/, '').split('/').slice(1);
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(parts[0] ?? '')) return null;
  const github = githubSpec(parts[0] ?? '', parts[1] ?? '');
  if (github === null) return null;
  const skill = parts[2];
  if (skill !== undefined && !isValidMarketplaceSkillSelector(skill))
    return null;
  return {
    ...github,
    ...(skill === undefined ? {} : { skill: skill.toLowerCase() }),
  };
}

function parseGitHubShorthand(
  value: string,
): GitHubMarketplaceSourceSpec | null {
  const separator = value.indexOf('@');
  const repository = separator === -1 ? value : value.slice(0, separator);
  const ref = separator === -1 ? undefined : value.slice(separator + 1);
  const parts = repository.split('/');
  if (parts.length !== 2) return null;
  return githubSpec(parts[0] ?? '', parts[1] ?? '', ref);
}

export function parseMarketplaceSourceSpec(
  input: string,
): MarketplaceSourceSpec {
  const value = input.trim();
  if (value.length === 0 || value.length > 2048) {
    throw new MarketplaceSourceSpecError('Marketplace source is invalid');
  }
  const skillsSh = parseSkillsShUrl(value);
  if (skillsSh !== null) return skillsSh;
  const github = value.toLowerCase().includes('github.com/')
    ? parseGitHubUrl(value)
    : parseGitHubShorthand(value);
  if (github !== null) return github;

  try {
    const url = new URL(value);
    if (
      url.protocol === 'https:' &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.search.length === 0 &&
      url.hash.length === 0 &&
      url.pathname.endsWith('/marketplace.json') &&
      url.toString().length <= 2048
    ) {
      return { type: 'url', url: url.toString() };
    }
  } catch {}
  throw new MarketplaceSourceSpecError(
    'Marketplace source must be a public GitHub repository, a GitHub-backed skills.sh URL, or an HTTPS marketplace.json URL',
  );
}

export function marketplaceSourceLabel(spec: MarketplaceSourceSpec): string {
  return spec.type === 'github'
    ? `${spec.owner}/${spec.repo}${spec.skill === undefined ? '' : `/${spec.skill.toLowerCase()}`}`
    : spec.url;
}

export function marketplaceSourceKey(spec: MarketplaceSourceSpec): string {
  if (spec.type !== 'github') return `url:${spec.url}`;
  const allowlist =
    spec.plugins === undefined
      ? ''
      : `#plugins=${[...new Set(spec.plugins.map((key) => key.toLowerCase()))].sort().join(',')}`;
  return `github:${spec.owner.toLowerCase()}/${spec.repo.toLowerCase()}${spec.ref === undefined ? '' : `@${spec.ref}`}${spec.skill === undefined ? '' : `#skill=${spec.skill.toLowerCase()}`}${allowlist}`;
}
