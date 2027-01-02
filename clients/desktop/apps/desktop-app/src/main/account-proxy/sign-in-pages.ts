import { timingSafeEqual } from 'node:crypto';
import type { AccountProxySignInProvider } from '@canopy/desktop-shared/types/account-proxy';

export const ACCOUNT_PROXY_SIGN_IN_TIMEOUT_MS = 10 * 60_000;

export { ACCOUNT_PROXY_SIGN_IN_STATE_PATTERN } from '@canopy/protocol/remote-control';

export function sameAccountProxySignInState(
  left: string,
  right: string,
): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

const SIGN_IN_HOSTS: Readonly<
  Record<AccountProxySignInProvider, readonly string[]>
> = {
  claude: ['claude.ai'],
  codex: ['auth.openai.com'],
};

export function accountProxySignInPage(
  provider: AccountProxySignInProvider,
  url: string,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    !SIGN_IN_HOSTS[provider].includes(parsed.hostname)
  ) {
    return null;
  }
  return parsed.href;
}
