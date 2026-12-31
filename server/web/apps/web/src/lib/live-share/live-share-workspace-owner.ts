import 'server-only';
import { isOrgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import { prisma } from '@/lib/prisma';
import {
  isReleasedLocalWorkspaceId,
  releasedLocalWorkspaceId,
} from '@/lib/tracked-workspaces/local-checkout-binding';
import type { Prisma } from '../../../generated/client';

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
