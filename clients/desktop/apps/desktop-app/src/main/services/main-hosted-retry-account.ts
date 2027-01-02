import type { AgentProviderType } from '@canopy/desktop-shared/types';
import { peekProviderAccountIdentity } from '../auth/provider-auth-state';
import { peekCanopyCloudAccountId } from '../lib/canopy-cloud-account-store';
import { getWorkspaceContextService } from '../lib/workspace-context-service';

export interface RetryAccount {
  readonly canopy: string | null | undefined;
  readonly provider: string | undefined;
  readonly organization: string | undefined;
}

function readOrganization(): string | undefined {
  try {
    const { context } = getWorkspaceContextService().getState();
    return context.kind === 'organization' ? context.organizationId : '';
  } catch {
    return undefined;
  }
}

export function readRetryAccount(provider: AgentProviderType): RetryAccount {
  return {
    canopy: peekCanopyCloudAccountId(),
    provider:
      provider === 'claude' || provider === 'codex'
        ? peekProviderAccountIdentity(provider)?.providerAccountKey
        : undefined,
    organization: readOrganization(),
  };
}

export function retryAccountChanged(
  failed: RetryAccount,
  now: RetryAccount,
): boolean {
  return (
    (failed.canopy !== undefined && failed.canopy !== now.canopy) ||
    failed.provider !== now.provider ||
    failed.organization !== now.organization
  );
}
