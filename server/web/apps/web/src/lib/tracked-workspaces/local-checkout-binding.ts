import { createHash } from 'node:crypto';
import type { Prisma } from '../../../generated/client';

export interface LocalCheckout {
  actorUserId: number;
  deviceId: string;
  installationGeneration: number;
  localWorkspaceId: string;
}

export interface CheckoutBindingClient {
  workspaceInstance: Pick<
    Prisma.TransactionClient['workspaceInstance'],
    'findUnique' | 'findMany' | 'update'
  >;
}

const LIVE_STATES = new Set(['CLAIMED', 'READY']);

const RELEASED_PREFIX = 'released_';

export function isReleasedLocalWorkspaceId(localWorkspaceId: string): boolean {
  return localWorkspaceId.startsWith(RELEASED_PREFIX);
}

export function releasedLocalWorkspaceId(
  trackedWorkspaceId: number,
  localWorkspaceId: string,
): string {
  const digest = createHash('sha256')
    .update(`${trackedWorkspaceId}:${localWorkspaceId}`)
    .digest('hex')
    .slice(0, 48);
  return `${RELEASED_PREFIX}${digest}`;
}

type Holder = Prisma.WorkspaceInstanceGetPayload<{
  select: {
    id: true;
    state: true;
    trackedWorkspaceId: true;
    trackedWorkspace: {
      select: { ownerType: true; ownerUserId: true; personalCatalogId: true };
    };
  };
}>;

async function findHolder(
  tx: CheckoutBindingClient,
  checkout: LocalCheckout,
): Promise<Holder | null> {
  return tx.workspaceInstance.findUnique({
    where: {
      actorUserId_deviceId_installationGeneration_localWorkspaceId: checkout,
    },
    select: {
      id: true,
      state: true,
      trackedWorkspaceId: true,
      trackedWorkspace: {
        select: { ownerType: true, ownerUserId: true, personalCatalogId: true },
      },
    },
  });
}

function isOwnPersonalRegistration(
  holder: Holder,
  actorUserId: number,
): boolean {
  return (
    holder.trackedWorkspace.ownerType === 'USER' &&
    holder.trackedWorkspace.ownerUserId === actorUserId &&
    holder.trackedWorkspace.personalCatalogId !== null
  );
}

async function giveWay(
  tx: CheckoutBindingClient,
  binding: { instanceId: number; trackedWorkspaceId: number; live: boolean },
  checkout: LocalCheckout,
): Promise<void> {
  await tx.workspaceInstance.update({
    where: { id: binding.instanceId },
    data: {
      localWorkspaceId: releasedLocalWorkspaceId(
        binding.trackedWorkspaceId,
        checkout.localWorkspaceId,
      ),
      ...(binding.live ? { state: 'DETACHED', detachedAt: new Date() } : {}),
    },
  });
}

export interface CheckoutTakeover {
  instanceId: number;
  live: boolean;
  trackedWorkspaceId: number;
  checkout: LocalCheckout;
}

export async function findCheckoutTakeoverForClaim(
  tx: CheckoutBindingClient,
  checkout: LocalCheckout,
  trackedWorkspaceId: number,
): Promise<CheckoutTakeover | null> {
  const holder = await findHolder(tx, checkout);
  if (holder === null || holder.trackedWorkspaceId === trackedWorkspaceId)
    return null;
  const live = LIVE_STATES.has(holder.state);
  if (live && !isOwnPersonalRegistration(holder, checkout.actorUserId))
    return null;
  return {
    instanceId: holder.id,
    live,
    trackedWorkspaceId: holder.trackedWorkspaceId,
    checkout,
  };
}

export async function applyCheckoutTakeover(
  tx: CheckoutBindingClient,
  takeover: CheckoutTakeover | null,
): Promise<void> {
  if (takeover === null) return;
  await giveWay(tx, takeover, takeover.checkout);
}

export async function takeLocalCheckoutForRegistration(
  tx: CheckoutBindingClient,
  checkout: LocalCheckout,
  trackedWorkspaceId: number,
): Promise<boolean> {
  const holder = await findHolder(tx, checkout);
  if (holder === null || holder.trackedWorkspaceId === trackedWorkspaceId)
    return true;
  if (LIVE_STATES.has(holder.state)) return false;
  await giveWay(
    tx,
    {
      instanceId: holder.id,
      trackedWorkspaceId: holder.trackedWorkspaceId,
      live: false,
    },
    checkout,
  );
  return true;
}

export async function returnLocalCheckoutToPersonal(
  tx: CheckoutBindingClient,
  checkout: LocalCheckout,
  released: { instanceId: number; trackedWorkspaceId: number },
): Promise<number | null> {
  const taken = await findReleasedPersonalRegistration(tx, checkout);
  if (taken === null) return null;
  await tx.workspaceInstance.update({
    where: { id: released.instanceId },
    data: {
      localWorkspaceId: releasedLocalWorkspaceId(
        released.trackedWorkspaceId,
        checkout.localWorkspaceId,
      ),
    },
  });
  await tx.workspaceInstance.update({
    where: { id: taken.id },
    data: {
      state: 'READY',
      localWorkspaceId: checkout.localWorkspaceId,
      detachedAt: null,
    },
  });
  return taken.trackedWorkspaceId;
}

export interface InstallationBinding {
  id: number;
  trackedWorkspaceId: number;
  actorUserId: number;
  deviceId: string;
  installationGeneration: number;
  localWorkspaceId: string;
  state: 'CLAIMED' | 'READY' | 'DETACHED' | 'ACCESS_REVOKED';
}

export async function findLentCheckouts(
  tx: CheckoutBindingClient,
  bindings: readonly InstallationBinding[],
): Promise<Map<number, string>> {
  const released = bindings.filter(
    (binding) =>
      binding.state === 'DETACHED' &&
      isReleasedLocalWorkspaceId(binding.localWorkspaceId),
  );
  const lent = new Map<number, string>();
  if (released.length === 0) return lent;
  const holders = await tx.workspaceInstance.findMany({
    where: {
      state: { in: ['CLAIMED', 'READY'] },
      OR: released.map((binding) => ({
        actorUserId: binding.actorUserId,
        deviceId: binding.deviceId,
        installationGeneration: binding.installationGeneration,
      })),
    },
    select: {
      actorUserId: true,
      deviceId: true,
      installationGeneration: true,
      localWorkspaceId: true,
    },
  });
  for (const binding of released) {
    const holder = holders.find(
      (candidate) =>
        candidate.actorUserId === binding.actorUserId &&
        candidate.deviceId === binding.deviceId &&
        candidate.installationGeneration === binding.installationGeneration &&
        releasedLocalWorkspaceId(
          binding.trackedWorkspaceId,
          candidate.localWorkspaceId,
        ) === binding.localWorkspaceId,
    );
    if (holder !== undefined) lent.set(binding.id, holder.localWorkspaceId);
  }
  return lent;
}

export async function findReleasedPersonalRegistration(
  tx: CheckoutBindingClient,
  checkout: LocalCheckout,
): Promise<{ id: number; trackedWorkspaceId: number } | null> {
  const candidates = await tx.workspaceInstance.findMany({
    where: {
      actorUserId: checkout.actorUserId,
      deviceId: checkout.deviceId,
      installationGeneration: checkout.installationGeneration,
      state: 'DETACHED',
      localWorkspaceId: { startsWith: RELEASED_PREFIX },
      trackedWorkspace: {
        ownerType: 'USER',
        ownerUserId: checkout.actorUserId,
        personalCatalogId: { not: null },
        state: 'ACTIVE',
      },
    },
    select: { id: true, trackedWorkspaceId: true, localWorkspaceId: true },
  });
  const taken = candidates.find(
    (candidate) =>
      candidate.localWorkspaceId ===
      releasedLocalWorkspaceId(
        candidate.trackedWorkspaceId,
        checkout.localWorkspaceId,
      ),
  );
  return taken === undefined
    ? null
    : { id: taken.id, trackedWorkspaceId: taken.trackedWorkspaceId };
}
