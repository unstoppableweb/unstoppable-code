// ---------------------------------------------------------------------------
// Cloud run owner policy (CAN-6169, plan CP-18): who a cloud run belongs to,
// and whether its definition may run for that owner. The rules are the
// desktop owner policy (`decideResourceContext`, the portable rules in
// `docs/shared-resource-authorization.md#resource-context-policy`), applied
// as strictly as `resource-context-v1`:
//
// - SYSTEM definitions (bundled, curated) and Personal ones run in every
//   context;
// - team and organization definitions run only in their own organization,
//   and one owned by the user's personal organization only in Personal;
// - a definition whose owner cannot be classified is `unknown-provenance`.
//
// The run owner is always explicit: `personal`, or an organization the
// signed-in user belongs to now. The navigation selection never decides it,
// and membership is checked again on every replay.
// ---------------------------------------------------------------------------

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

/** The desktop policy's denial reasons, as cloud runs use them. */
export type CloudRunOwnerDenial =
  | 'context-mismatch'
  | 'access-removed'
  | 'unknown-provenance';

export type CloudRunOwnerDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: CloudRunOwnerDenial };

/** The account facts the policy reads; the web core session supplies them. */
export interface CloudRunAccount {
  /** `user:<externalId>`. */
  readonly principalId: string;
  readonly userExternalId: string;
  readonly organizationExternalIds: readonly string[];
  readonly organizationTeamExternalIds: readonly string[];
  readonly personalOrganizationExternalId: string | null;
}

/** A serialized run owner as a workspace context, or null when malformed. */
export function runOwnerContext(owner: string): WorkspaceContext | null {
  return parseWorkspaceContext(owner);
}

/**
 * Whether `account` may act for `owner` now: always for Personal, and for an
 * organization only while the account belongs to it.
 */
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

/**
 * Whether a definition owned by `definitionOwner` (a `ResourceOwner`, or
 * anything a source reported) may run for `runOwner`.
 */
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

/** The operation owner recorded for a run: the person, or the organization. */
export function operationOwnerOf(
  owner: WorkspaceContext,
  account: CloudRunAccount,
): OperationOwner {
  return owner.kind === 'personal'
    ? { kind: 'principal', id: account.principalId }
    : { kind: 'organization', id: owner.organizationId };
}

/**
 * The account a run counts against: its accountable person or organization.
 * Each account has its own concurrency cap and queue.
 */
export function admissionQueueKeyOf(owner: OperationOwner): string {
  return `${owner.kind}:${owner.id}`;
}

/**
 * Whether `account` may control a recorded run (resume, retry, rerun): its
 * own person for a Personal run, a current member for an organization's.
 */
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

/** The serialized run owner of a recorded operation owner. */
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
