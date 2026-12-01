// ---------------------------------------------------------------------------
// Verified work owner (CAN-3462).
//
// Desktop sends the owner of the work it is doing (`x-canopy-work-owner`:
// `personal` | `org:<uuid>`); Cloud sessions are owned by the workspace their
// chat lives in. Billing (CAN-3463) and policy (CAN-3464) must act on a
// VERIFIED owner, never on the raw claim. This module is the single place that
// turns each entry point's owner source into one of three outcomes:
//
// - `verified`: the owner is Personal, or an organization the principal is a
//   member of right now;
// - `missing`: no owner could be established (an older desktop that sends no
//   header, or a Core session no chat is bound to yet). Callers keep today's
//   behavior and log it; refusing these is deliberately out of scope;
// - `refused`: the owner is malformed, or an organization the principal does
//   not belong to. Callers refuse the request. A refusal never falls back to
//   Personal or to another organization.
//
// Membership is checked in memory against the principal's memberships, which
// the auth layer already loaded. Removing a member deletes its
// `OrganizationUser` row and deleting an organization purges them, so the
// loaded set is authoritative and the hot path pays no extra query. Any
// `OrganizationUser` row counts as membership whatever its role; role-based
// refusal belongs to policy (CAN-3464).
//
// This module is pure (no Prisma, no logging) so browser-route services can
// import it; the database-backed Core-session lookup and the request-level
// helpers live in `resolve-work-owner.ts`.
// ---------------------------------------------------------------------------

import {
  AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE,
  parseWorkspaceContext,
} from '@canopy/protocol';
import type { OrganizationMembershipRef } from '@/lib/canopy-api-auth';

/** An owner the server has verified against the principal's memberships. */
export type VerifiedWorkOwner =
  | { kind: 'personal' }
  | {
      kind: 'organization';
      /** Organization internal id, so billing can pick the pool directly. */
      id: number;
      /** Organization wire id (lower-case UUID). */
      externalId: string;
    };

/** Where a verified owner came from. */
export type WorkOwnerSourceKind = 'claim' | 'cloud-workspace' | 'core-session';

/** Refusal codes; both are members of `CanopyProxyErrorCode`. */
export type WorkOwnerRefusalCode = 'invalid_request' | 'work_owner_not_member';

export type WorkOwnerResolution =
  | {
      status: 'verified';
      owner: VerifiedWorkOwner;
      source: WorkOwnerSourceKind;
    }
  | { status: 'missing'; reason: 'no-claim' | 'unbound-session' }
  | { status: 'refused'; code: WorkOwnerRefusalCode; message: string };

export type WorkOwnerRefusal = Extract<
  WorkOwnerResolution,
  { status: 'refused' }
>;

/** The organization that owns a Cloud workspace, or `null` for Personal. */
export interface WorkspaceOwnerOrganizationRef {
  id: number;
  externalId: string;
}

export function verifiedWorkOwnerForWorkspace(
  ownerOrganization: WorkspaceOwnerOrganizationRef | null | undefined,
): VerifiedWorkOwner {
  return ownerOrganization
    ? {
        kind: 'organization',
        id: ownerOrganization.id,
        externalId: ownerOrganization.externalId,
      }
    : { kind: 'personal' };
}

export type WorkOwnerSource =
  /** The desktop's `x-canopy-work-owner` header value, as received. */
  | { kind: 'claim'; header: string | null }
  /** A Cloud workspace whose owner the caller has already loaded. */
  | {
      kind: 'cloud-workspace';
      ownerOrganization: WorkspaceOwnerOrganizationRef | null;
    }
  /** A Core session; the owner is the workspace of the chat bound to it. */
  | { kind: 'core-session'; coreSessionId: string | null; userId: number };

const MALFORMED_CLAIM_MESSAGE = 'The work owner is not valid.';
const AMBIGUOUS_SESSION_MESSAGE =
  'This session is bound to more than one chat.';

function refuse(code: WorkOwnerRefusalCode, message: string): WorkOwnerRefusal {
  return { status: 'refused', code, message };
}

function notMember(): WorkOwnerRefusal {
  return refuse('work_owner_not_member', AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE);
}

function verifyOrganization(
  organization: WorkspaceOwnerOrganizationRef,
  memberships: readonly OrganizationMembershipRef[],
  source: WorkOwnerSourceKind,
): WorkOwnerResolution {
  const membership = memberships.find(
    (candidate) => candidate.id === organization.id,
  );
  if (!membership) return notMember();
  return {
    status: 'verified',
    owner: {
      kind: 'organization',
      id: membership.id,
      externalId: membership.externalId.toLowerCase(),
    },
    source,
  };
}

/** Current or superseded chat rows bound to a Core session. */
export interface CoreSessionBinding {
  workspace: {
    ownerOrganization: WorkspaceOwnerOrganizationRef | null;
    account: { userId: number };
  };
}

function resolveClaim(
  header: string | null,
  memberships: readonly OrganizationMembershipRef[],
): WorkOwnerResolution {
  if (header === null || header.trim() === '') {
    return { status: 'missing', reason: 'no-claim' };
  }
  const context = parseWorkspaceContext(header.trim());
  if (context === null) {
    return refuse('invalid_request', MALFORMED_CLAIM_MESSAGE);
  }
  if (context.kind === 'personal') {
    return { status: 'verified', owner: { kind: 'personal' }, source: 'claim' };
  }
  // An unknown organization and one the user is not (or no longer) in are the
  // same answer: the claim names nothing this principal may bill against.
  const membership = memberships.find(
    (candidate) =>
      candidate.externalId.toLowerCase() === context.organizationId,
  );
  if (!membership) return notMember();
  return {
    status: 'verified',
    owner: {
      kind: 'organization',
      id: membership.id,
      externalId: context.organizationId,
    },
    source: 'claim',
  };
}

/**
 * Decide the owner of a Core session from the chats bound to it (at most two
 * are read). Agentic-core mints the first key before any chat carries the
 * session id. Superseded sessions are included from `CloudChatCoreSession`, so
 * both current and historical bindings resolve through the same rules.
 */
export function verifyCoreSessionWorkOwner(
  bindings: readonly CoreSessionBinding[],
  userId: number,
  memberships: readonly OrganizationMembershipRef[],
): WorkOwnerResolution {
  const [chat, second] = bindings;
  if (!chat) return { status: 'missing', reason: 'unbound-session' };
  if (second) return refuse('invalid_request', AMBIGUOUS_SESSION_MESSAGE);
  if (chat.workspace.account.userId !== userId) return notMember();
  const ownerOrganization = chat.workspace.ownerOrganization;
  if (ownerOrganization === null) {
    return {
      status: 'verified',
      owner: { kind: 'personal' },
      source: 'core-session',
    };
  }
  return verifyOrganization(ownerOrganization, memberships, 'core-session');
}

/**
 * Verify an owner that needs no database read: the desktop's claim, or a Cloud
 * workspace owner the caller already loaded.
 */
export function verifyWorkOwner(
  source: Exclude<WorkOwnerSource, { kind: 'core-session' }>,
  memberships: readonly OrganizationMembershipRef[],
): WorkOwnerResolution {
  if (source.kind === 'claim') {
    return resolveClaim(source.header, memberships);
  }
  return source.ownerOrganization === null
    ? {
        status: 'verified',
        owner: { kind: 'personal' },
        source: 'cloud-workspace',
      }
    : verifyOrganization(
        source.ownerOrganization,
        memberships,
        'cloud-workspace',
      );
}

/** HTTP status for a refusal: a malformed owner is 400, a non-member 403. */
export function workOwnerRefusalStatus(code: WorkOwnerRefusalCode): 400 | 403 {
  return code === 'invalid_request' ? 400 : 403;
}

/**
 * A refusal thrown by services whose callers map errors to responses (Cloud
 * auto routing, CAN-3462). Routes answer the coded
 * `{ error: { code, message } }` body with {@link WorkOwnerRefusedError.status};
 * nothing is routed, funded, or recorded.
 */
export class WorkOwnerRefusedError extends Error {
  readonly code: WorkOwnerRefusalCode;
  readonly status: 400 | 403;

  constructor(refusal: WorkOwnerRefusal) {
    super(refusal.message);
    this.name = 'WorkOwnerRefusedError';
    this.code = refusal.code;
    this.status = workOwnerRefusalStatus(refusal.code);
  }
}
