const GITHUB_EMAILS_URL = 'https://api.github.com/user/emails';
const GITHUB_NOREPLY_SUFFIX = '@users.noreply.github.com';
const GITHUB_EMAIL_FETCH_TIMEOUT_MS = 5000;

/**
 * Parse a GitHub `GET /user/emails` payload into the set of addresses the user
 * provably owns: keep only `verified: true`, drop GitHub no-reply addresses,
 * lowercase, and de-duplicate. Exported separately from the fetch so the
 * filtering rules can be unit-tested without mocking the network.
 */
export function parseGithubVerifiedEmails(payload: unknown): string[] {
  if (!Array.isArray(payload)) {
    return [];
  }

  const result = new Set<string>();
  for (const entry of payload) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    if (!('email' in entry) || !('verified' in entry)) {
      continue;
    }
    const { email, verified } = entry;
    if (typeof email !== 'string' || verified !== true) {
      continue;
    }
    const normalized = email.trim().toLowerCase();
    if (normalized.length === 0 || normalized.endsWith(GITHUB_NOREPLY_SUFFIX)) {
      continue;
    }
    result.add(normalized);
  }
  return [...result];
}

/**
 * Fetch the user's verified, non-no-reply GitHub email addresses using a fresh
 * OAuth access token. Returns lowercased, de-duplicated addresses. The caller is
 * responsible for treating failures as best-effort (never block sign-in).
 */
export async function fetchGithubVerifiedEmails(
  accessToken: string,
): Promise<string[]> {
  if (!accessToken) {
    return [];
  }

  const response = await fetch(GITHUB_EMAILS_URL, {
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Canopy',
    },
    signal: AbortSignal.timeout(GITHUB_EMAIL_FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`GitHub /user/emails responded with ${response.status}`);
  }

  const payload: unknown = await response.json();
  return parseGithubVerifiedEmails(payload);
}
