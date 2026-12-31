import {
  AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE,
  parseWorkspaceContext,
} from '@canopy/protocol';
import type { OrganizationMembershipRef } from '@/lib/canopy-api-auth';

export type VerifiedWorkOwner =
  | { kind: 'personal' }
  | {
      kind: 'organization';
      id: number;
      externalId: string;
    };

export type WorkOwnerSourceKind = 'claim' | 'cloud-workspace' | 'core-session';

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
  | { kind: 'claim'; header: string | null }
  | {
      kind: 'cloud-workspace';
      ownerOrganization: WorkspaceOwnerOrganizationRef | null;
    }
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

export function workOwnerRefusalStatus(code: WorkOwnerRefusalCode): 400 | 403 {
  return code === 'invalid_request' ? 400 : 403;
}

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
