import type { Prisma } from '../../../../generated/client';
import {
  findReleasedPersonalRegistration,
  type LocalCheckout,
} from '../local-checkout-binding';
import { mergePersonalProject } from './duplicates';
import { recordProjectLifecycleEvent } from './lifecycle-events';
import { moveProjectMemory } from './memory-hook';

interface MovedTo {
  id: number;
  externalId: string;
  ownerType: 'USER' | 'ORGANIZATION';
  organizationExternalId: string | null;
}

async function hasLiveBinding(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<boolean> {
  return (
    (await tx.workspaceInstance.count({
      where: { trackedWorkspaceId, state: { in: ['CLAIMED', 'READY'] } },
    })) > 0
  );
}

export async function settleCompletedCheckoutMove(
  tx: Prisma.TransactionClient,
  checkout: LocalCheckout,
  to: MovedTo,
  at: Date,
): Promise<void> {
  const taken = await findReleasedPersonalRegistration(tx, checkout);
  if (taken === null || taken.trackedWorkspaceId === to.id) return;
  const from = await tx.trackedWorkspace.findUnique({
    where: { id: taken.trackedWorkspaceId },
    select: { id: true, externalId: true, redirectToId: true },
  });
  if (from === null || from.redirectToId !== null) return;
  if (await hasLiveBinding(tx, from.id)) return;
  if (to.ownerType === 'USER') {
    await mergePersonalProject(tx, {
      userId: checkout.actorUserId,
      duplicate: from,
      canonical: to,
      at,
    });
    return;
  }
  if (to.organizationExternalId === null) return;
  await tx.trackedWorkspace.update({
    where: { id: from.id },
    data: { redirectToId: to.id },
  });
  await moveProjectMemory(tx, {
    userId: checkout.actorUserId,
    fromProjectId: from.externalId,
    to,
    at,
  });
  await recordProjectLifecycleEvent(tx, {
    trackedWorkspaceId: from.id,
    audienceUserId: checkout.actorUserId,
    event: {
      type: 'moved_to_organization',
      fromProjectId: from.externalId,
      toProjectId: to.externalId,
      organizationId: to.organizationExternalId,
      at: at.toISOString(),
    },
  });
}

export async function settleCheckoutReturnedToPersonal(
  tx: Prisma.TransactionClient,
  input: {
    actorUserId: number;
    from: { id: number; externalId: string };
    personalTrackedWorkspaceId: number;
    at: Date;
  },
): Promise<void> {
  const personal = await tx.trackedWorkspace.findUnique({
    where: { id: input.personalTrackedWorkspaceId },
    select: { id: true, externalId: true, redirectToId: true },
  });
  if (personal === null || personal.redirectToId !== input.from.id) return;
  await tx.trackedWorkspace.update({
    where: { id: personal.id },
    data: { redirectToId: null },
  });
  await moveProjectMemory(tx, {
    userId: input.actorUserId,
    fromProjectId: input.from.externalId,
    to: personal,
    at: input.at,
  });
  await recordProjectLifecycleEvent(tx, {
    trackedWorkspaceId: input.from.id,
    audienceUserId: input.actorUserId,
    event: {
      type: 'moved_to_personal',
      fromProjectId: input.from.externalId,
      toProjectId: personal.externalId,
      at: input.at.toISOString(),
    },
  });
}
