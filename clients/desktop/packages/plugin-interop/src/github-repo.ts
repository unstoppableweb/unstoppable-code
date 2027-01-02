export function parseGitHubRepo(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(
    /^https?:\/\/(?:www\.)?github\.com\/([^/]+\/[^/]+?)(?:\.git)?(?:\/.*)?$/i,
  );
  if (urlMatch) return urlMatch[1];

  const shortMatch = trimmed.match(/^([^/\s]+\/[^/\s]+)$/);
  if (shortMatch) return shortMatch[1];

  return null;
}

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const GITHUB_REPOSITORY = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

export function parseShareableGitHubSource(
  sourceUrl: string | null | undefined,
): string | undefined {
  const trimmed = (sourceUrl ?? '').trim();
  if (trimmed.length === 0) return undefined;
  let owner: string;
  let repo: string;
  if (trimmed.includes('://')) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== '' ||
      !GITHUB_HOSTS.has(url.hostname.toLowerCase())
    ) {
      return undefined;
    }
    const segments = url.pathname.split('/').filter((part) => part !== '');
    if (segments.length !== 2) return undefined;
    [owner, repo] = segments;
  } else {
    if (trimmed.startsWith('git@') || /[\s?#@:]/.test(trimmed)) {
      return undefined;
    }
    const segments = trimmed.split('/');
    if (segments.length !== 2) return undefined;
    [owner, repo] = segments;
  }
  repo = repo.endsWith('.git') ? repo.slice(0, -'.git'.length) : repo;
  if (!GITHUB_OWNER.test(owner) || !GITHUB_REPOSITORY.test(repo)) {
    return undefined;
  }
  return `${owner}/${repo}`;
}
