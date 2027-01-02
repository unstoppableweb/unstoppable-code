import type { AccountProxySignInProvider } from '@canopy/desktop-shared/types/account-proxy';

export interface AccountProxySignInPageRequest {
  readonly provider: AccountProxySignInProvider;
  readonly url: string;
  readonly state: string;
}

export interface AccountProxySignInCallback {
  readonly state: string;
  readonly code: string | null;
  readonly error: string | null;
}

export interface AccountProxyRemoteSignInTarget {
  readonly controllerDeviceId: string;
  open(page: AccountProxySignInPageRequest): Promise<void>;
  end(state: string): void;
  onClosed(listener: () => void): () => void;
}

export type AccountProxyRemoteSignInProvider = (sender: {
  id: number;
}) => AccountProxyRemoteSignInTarget | null;

let provider: AccountProxyRemoteSignInProvider | null = null;

export function setAccountProxyRemoteSignInProvider(
  next: AccountProxyRemoteSignInProvider | null,
): void {
  provider = next;
}

export function accountProxyRemoteSignInFor(sender: {
  id: number;
}): AccountProxyRemoteSignInTarget | null {
  return provider?.(sender) ?? null;
}
