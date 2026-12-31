export interface GitHubCliHostEntry {
  readonly active: boolean;
  readonly login: string;
  readonly tokenSource: string;
}

export type GitHubCliObservation =
  | { readonly kind: 'not-installed' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'unparseable-output' }
  | { readonly kind: 'hosts'; readonly entries: readonly GitHubCliHostEntry[] };

export type GitHubCliStatusRun =
  | { readonly kind: 'not-installed' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'output'; readonly stdout: string };

const GITHUB_HOST = 'github.com';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHostEntry(
  value: unknown,
): value is GitHubCliHostEntry & { host: string } {
  return (
    isRecord(value) &&
    typeof value.active === 'boolean' &&
    typeof value.host === 'string' &&
    typeof value.login === 'string' &&
    typeof value.tokenSource === 'string'
  );
}

export function parseGitHubCliStatusOutput(
  stdout: string,
): GitHubCliObservation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: 'unparseable-output' };
  }
  if (!isRecord(parsed) || !isRecord(parsed.hosts))
    return { kind: 'hosts', entries: [] };
  const rawEntries = parsed.hosts[GITHUB_HOST];
  if (!Array.isArray(rawEntries)) return { kind: 'hosts', entries: [] };
  return {
    kind: 'hosts',
    entries: rawEntries
      .filter(isHostEntry)
      .map(({ active, login, tokenSource }) => ({
        active,
        login,
        tokenSource,
      })),
  };
}
