import type { AgentProviderType } from '@canopy/desktop-shared/types';
import { peekProviderAccountIdentity } from '../auth/provider-auth-state';

export function signedInModelAccount(
  provider: AgentProviderType | undefined,
): string | undefined {
  return provider === 'claude' || provider === 'codex'
    ? (peekProviderAccountIdentity(provider)?.accountEmail ?? undefined)
    : undefined;
}
