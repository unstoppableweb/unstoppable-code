import type { OperationOwner } from '@canopy/protocol/canopy-core';
import {
  isResourceOwner,
  resourceOwnerContext,
} from '@canopy/protocol/resource-owner';
import {
  isOwnerInContext,
  parseWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';

export type CloudRunOwnerDenial =
  | 'context-mismatch'
  | 'access-removed'
  | 'unknown-provenance';

export type CloudRunOwnerDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: CloudRunOwnerDenial };

export interface CloudRunAccount {
  readonly principalId: string;
  readonly userExternalId: string;
  readonly organizationExternalIds: readonly string[];
  readonly organizationTeamExternalIds: readonly string[];
  readonly personalOrganizationExternalId: string | null;
}

export function runOwnerContext(owner: string): WorkspaceContext | null {
  return parseWorkspaceContext(owner);
}

export function decideRunOwnerMembership(
  owner: WorkspaceContext,
  account: CloudRunAccount,
): CloudRunOwnerDecision {
  if (owner.kind === 'personal') return { allow: true };
  return account.organizationExternalIds.some(
    (id) => id.toLowerCase() === owner.organizationId,
  )
    ? { allow: true }
    : { allow: false, reason: 'access-removed' };
}

export function decideDefinitionOwner(
  definitionOwner: unknown,
  runOwner: WorkspaceContext,
  account: CloudRunAccount,
): CloudRunOwnerDecision {
  if (!isResourceOwner(definitionOwner))
    return { allow: false, reason: 'unknown-provenance' };
  const owned = resourceOwnerContext(definitionOwner);
  if (owned === 'global' || owned === 'personal') return { allow: true };
  return isOwnerInContext(
    {
      kind: 'organization',
      organizationId: owned.organizationId.toLowerCase(),
    },
    runOwner,
    account.personalOrganizationExternalId?.toLowerCase() ?? null,
  )
    ? { allow: true }
    : { allow: false, reason: 'context-mismatch' };
}

export function operationOwnerOf(
  owner: WorkspaceContext,
  account: CloudRunAccount,
): OperationOwner {
  return owner.kind === 'personal'
    ? { kind: 'principal', id: account.principalId }
    : { kind: 'organization', id: owner.organizationId };
}

export function admissionQueueKeyOf(owner: OperationOwner): string {
  return `${owner.kind}:${owner.id}`;
}

export function decideRunControl(
  owner: OperationOwner,
  account: CloudRunAccount,
): CloudRunOwnerDecision {
  switch (owner.kind) {
    case 'principal':
      return owner.id === account.principalId
        ? { allow: true }
        : { allow: false, reason: 'access-removed' };
    case 'organization':
      return decideRunOwnerMembership(
        { kind: 'organization', organizationId: owner.id },
        account,
      );
    case 'system':
      return { allow: false, reason: 'access-removed' };
  }
}

export function runOwnerOf(owner: OperationOwner): string | null {
  switch (owner.kind) {
    case 'principal':
      return 'personal';
    case 'organization': {
      const context = parseWorkspaceContext(`org:${owner.id}`);
      return context === null ? null : serializeWorkspaceContext(context);
    }
    case 'system':
      return null;
  }
}
