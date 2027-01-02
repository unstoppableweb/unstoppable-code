import type { TelemetrySharingVisibility } from '@canopy/protocol/preferences';
import {
  LedgerUuidSchema,
  type LedgerContainer,
} from '@canopy/protocol/canopy-core';
import type {
  LedgerRequestedAudience,
  LedgerScopeAudience,
} from '@canopy/protocol/ledger-sync';

export interface LedgerSyncScope {
  readonly accountId: string | null;
  readonly container: LedgerContainer;
}

export type LedgerWorkspaceOwner =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'organization';
      readonly organizationId: string;
      readonly projectId: string;
    }
  | { readonly kind: 'unknown' };

export interface LedgerSyncAccount {
  readonly id: string;
  readonly organizationIds: ReadonlySet<string>;
  readonly lapsedOrganizationIds: ReadonlySet<string>;
  readonly summaries: TelemetrySharingVisibility;
  readonly summariesProhibited: boolean;
}

export type LedgerSyncHold = 'local_only' | 'policy_restricted';

export type LedgerSyncDisposition =
  | { readonly kind: 'sync'; readonly audience: LedgerRequestedAudience }
  | {
      readonly kind: 'hold';
      readonly hold: LedgerSyncHold;
      readonly canNarrow: boolean;
    };

const PRIVATE_AUDIENCE: LedgerRequestedAudience = { kind: 'private' };

function isUuid(value: string): boolean {
  return LedgerUuidSchema.safeParse(value).success;
}

function hold(hold: LedgerSyncHold, canNarrow: boolean): LedgerSyncDisposition {
  return { kind: 'hold', hold, canNarrow };
}

export function ledgerAccountHold(
  account: LedgerSyncAccount,
): LedgerSyncHold | null {
  if (account.summariesProhibited) return 'policy_restricted';
  return account.summaries === 'off' ? 'local_only' : null;
}

export function ledgerSyncPolicyKey(account: LedgerSyncAccount | null): string {
  if (account === null) return 'signed_out';
  return JSON.stringify([
    account.id,
    Array.from(account.organizationIds).sort(),
    Array.from(account.lapsedOrganizationIds).sort(),
    account.summaries,
    account.summariesProhibited,
  ]);
}

export function isLedgerScopeOfAccount(
  scopeAccountId: string | null,
  account: LedgerSyncAccount | null,
): account is LedgerSyncAccount {
  return (
    scopeAccountId !== null &&
    account !== null &&
    scopeAccountId === account.id &&
    isUuid(scopeAccountId)
  );
}

function globalAudience(
  scope: LedgerSyncScope,
  account: LedgerSyncAccount,
): LedgerRequestedAudience {
  const { container } = scope;
  if (
    container.kind !== 'global' ||
    container.owner.kind !== 'organization' ||
    account.summaries !== 'organization'
  ) {
    return PRIVATE_AUDIENCE;
  }
  const { organizationId } = container.owner;
  if (
    !account.organizationIds.has(organizationId) ||
    account.lapsedOrganizationIds.has(organizationId)
  ) {
    return PRIVATE_AUDIENCE;
  }
  return { kind: 'organization_global', organizationId };
}

function organizationAudience(
  scope: LedgerSyncScope,
  account: LedgerSyncAccount,
  owner: LedgerWorkspaceOwner,
): LedgerRequestedAudience {
  if (scope.container.kind === 'global') return globalAudience(scope, account);
  if (
    scope.container.kind === 'advisor_entry' ||
    owner.kind !== 'organization' ||
    account.summaries !== 'organization' ||
    !account.organizationIds.has(owner.organizationId) ||
    account.lapsedOrganizationIds.has(owner.organizationId) ||
    !isUuid(owner.projectId)
  ) {
    return PRIVATE_AUDIENCE;
  }
  return { kind: 'organization', trackedWorkspaceId: owner.projectId };
}

export function resolveLedgerSyncDisposition(
  scope: LedgerSyncScope,
  account: LedgerSyncAccount | null,
  owner: LedgerWorkspaceOwner,
): LedgerSyncDisposition {
  if (!isLedgerScopeOfAccount(scope.accountId, account)) {
    return hold('local_only', false);
  }
  const held = ledgerAccountHold(account);
  if (held !== null) return hold(held, true);
  return {
    kind: 'sync',
    audience: organizationAudience(scope, account, owner),
  };
}

export function desiredLedgerAudience(
  disposition: LedgerSyncDisposition,
): LedgerRequestedAudience {
  return disposition.kind === 'sync' ? disposition.audience : PRIVATE_AUDIENCE;
}

export function isLedgerAudienceApplied(
  requested: LedgerRequestedAudience,
  applied: LedgerScopeAudience | null,
): boolean {
  if (applied === null) return false;
  switch (requested.kind) {
    case 'private':
      return applied.kind === 'private';
    case 'organization':
      return (
        applied.kind === 'organization' &&
        applied.trackedWorkspaceId === requested.trackedWorkspaceId
      );
    case 'organization_global':
      return (
        applied.kind === 'organization_global' &&
        applied.organizationId === requested.organizationId
      );
  }
}
