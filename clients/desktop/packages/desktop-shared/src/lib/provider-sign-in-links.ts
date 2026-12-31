export type ProviderSignInLinkKind = 'codex' | 'cursor';

const SIGN_IN_HOSTS: Readonly<Record<ProviderSignInLinkKind, string>> = {
  codex: 'auth.openai.com',
  cursor: 'cursor.com',
};

const REMOTE_SIGN_IN_HOSTS: ReadonlySet<string> = new Set([
  ...Object.values(SIGN_IN_HOSTS),
  'github.com',
  'claude.ai',
  'claude.com',
  'platform.claude.com',
  'console.anthropic.com',
  'accounts.google.com',
]);

function httpsUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === ''
    ? url
    : null;
}

export function isProviderSignInLink(
  kind: ProviderSignInLinkKind,
  value: string,
): boolean {
  return httpsUrl(value)?.hostname === SIGN_IN_HOSTS[kind];
}

export function isRemoteSignInLink(value: string): boolean {
  const url = httpsUrl(value);
  return url !== null && REMOTE_SIGN_IN_HOSTS.has(url.hostname);
}
