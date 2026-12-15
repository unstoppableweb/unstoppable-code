import 'server-only';
import { isOrgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import { prisma } from '@/lib/prisma';
import {
  isReleasedLocalWorkspaceId,
  releasedLocalWorkspaceId,
} from '@/lib/tracked-workspaces/local-checkout-binding';
import type { Prisma } from '../../../generated/client';

/**
 * Who owns an entry's workspace, as the server knows it (CAN-10169, CAN-10118
 * D28). The desktop names the workspace by its local workspace id; the
 * organization comes from the owner's project binding for that id, never
 * from the desktop:
 *
 * - A live binding (`CLAIMED` or `READY`) to an organization project: that
 *   organization, while the owner is still a member.
 * - A live binding to the owner's own Personal registration, or no binding
 *   at all: personal. A Personal workspace has no server record by design.
 * - A released (`DETACHED`, `ACCESS_REVOKED`) organization binding with no
 *   live one, a binding to someone else's or a deleted project, live
 *   bindings that disagree, or an organization the owner left: unverified.
 *   Nothing is shared, so an organization's workspace can't fall back to
 *   personal by detaching. A released Personal registration carries no
 *   organization and reads as personal.
 * - An organization's default Chats id (`cowork-org-<orgId>`) with no live
 *   binding names that organization, so it is unverified rather than
 *   personal; a re-keyed (`released_`) id is the server's own, never a
 *   desktop's, so it is unverified too (CAN-10177).
 *
 * The desktop still chooses which workspace id it sends. A modified desktop
 * can name another workspace than the entry is in; this only stops it from
 * calling an organization-bound workspace personal (docs/live-share.md).
 */
export type LiveShareWorkspaceOwner =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly organizationId: number }
  | { readonly kind: 'unverified' };

type Db = Pick<
  Prisma.TransactionClient,
  'workspaceInstance' | 'organizationUser'
>;

const LIVE_STATES = new Set(['CLAIMED', 'READY']);

const BINDING_SELECT = {
  state: true,
  trackedWorkspaceId: true,
  localWorkspaceId: true,
  trackedWorkspace: {
    select: {
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationId: true,
      state: true,
      ownerOrganization: { select: { personalOwnerUserId: true } },
    },
  },
} as const;

type Binding = Prisma.WorkspaceInstanceGetPayload<{
  select: typeof BINDING_SELECT;
}>;

const PERSONAL: LiveShareWorkspaceOwner = { kind: 'personal' };
const UNVERIFIED: LiveShareWorkspaceOwner = { kind: 'unverified' };

function ownerOfBinding(
  binding: Binding,
  ownerUserId: number,
): LiveShareWorkspaceOwner {
  const project = binding.trackedWorkspace;
  if (project.state === 'DELETED') return UNVERIFIED;
  if (project.ownerType === 'USER') {
    return project.ownerUserId === ownerUserId ? PERSONAL : UNVERIFIED;
  }
  if (project.ownerOrganizationId === null) return UNVERIFIED;
  // The owner's own personal organization is the owner themself; anyone
  // else's is not theirs to share from.
  const personalOwner = project.ownerOrganization?.personalOwnerUserId ?? null;
  if (personalOwner !== null) {
    return personalOwner === ownerUserId ? PERSONAL : UNVERIFIED;
  }
  return { kind: 'organization', organizationId: project.ownerOrganizationId };
}

function sameOwner(
  left: LiveShareWorkspaceOwner,
  right: LiveShareWorkspaceOwner,
): boolean {
  if (left.kind !== right.kind) return false;
  return (
    left.kind !== 'organization' ||
    (right.kind === 'organization' &&
      left.organizationId === right.organizationId)
  );
}

export async function resolveLiveShareWorkspaceOwner(
  ownerUserId: number,
  localWorkspaceId: string,
  db: Db = prisma,
): Promise<LiveShareWorkspaceOwner> {
  if (isReleasedLocalWorkspaceId(localWorkspaceId)) return UNVERIFIED;
  // One binding per device and installation can hold the id; an
  // organization's default Chats id is the same on every device.
  const holders = await db.workspaceInstance.findMany({
    where: { actorUserId: ownerUserId, localWorkspaceId },
    select: BINDING_SELECT,
  });
  const live = holders.filter((binding) => LIVE_STATES.has(binding.state));
  let owner: LiveShareWorkspaceOwner;
  if (live.length > 0) {
    const owners = live.map((binding) => ownerOfBinding(binding, ownerUserId));
    const [first] = owners;
    owner =
      first !== undefined && owners.every((each) => sameOwner(each, first))
        ? first
        : UNVERIFIED;
  } else if (isOrgDefaultCoworkWorkspaceId(localWorkspaceId)) {
    owner = UNVERIFIED;
  } else {
    // A binding that gave the id up to a later claim keeps a re-keyed id
    // (local-checkout-binding.ts); find those too. Only organization
    // projects can refuse, so only those are read.
    const rekeyed = await db.workspaceInstance.findMany({
      where: {
        actorUserId: ownerUserId,
        localWorkspaceId: { startsWith: 'released_' },
        trackedWorkspace: { ownerType: 'ORGANIZATION' },
      },
      select: BINDING_SELECT,
    });
    const released = [
      ...holders,
      ...rekeyed.filter(
        (binding) =>
          binding.localWorkspaceId ===
          releasedLocalWorkspaceId(
            binding.trackedWorkspaceId,
            localWorkspaceId,
          ),
      ),
    ];
    // A released organization binding refuses, unless it classifies as the
    // owner's own personal organization, as the live path reads it. A
    // released Personal registration carries no organization.
    owner = released.some(
      (binding) =>
        binding.trackedWorkspace.ownerType === 'ORGANIZATION' &&
        ownerOfBinding(binding, ownerUserId).kind !== 'personal',
    )
      ? UNVERIFIED
      : PERSONAL;
  }
  if (owner.kind !== 'organization') return owner;
  const membership = await db.organizationUser.findFirst({
    where: { organizationId: owner.organizationId, userId: ownerUserId },
    select: { userId: true },
  });
  return membership === null ? UNVERIFIED : owner;
}

/**
 * Whether a live share's workspace still belongs to the share's organization,
 * or to none for a personal share, as its owner's binding says now. A share
 * from before workspaces were recorded never stands.
 */
export async function liveShareWorkspaceStands(
  share: {
    readonly ownerUserId: number;
    readonly organizationId: number | null;
    readonly hostWorkspaceId: string | null;
  },
  db: Db = prisma,
): Promise<boolean> {
  if (share.hostWorkspaceId === null) return false;
  const owner = await resolveLiveShareWorkspaceOwner(
    share.ownerUserId,
    share.hostWorkspaceId,
    db,
  );
  if (owner.kind === 'unverified') return false;
  return owner.kind === 'organization'
    ? owner.organizationId === share.organizationId
    : share.organizationId === null;
}
