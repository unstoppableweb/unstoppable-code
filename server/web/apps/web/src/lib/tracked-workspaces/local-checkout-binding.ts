import { createHash } from 'node:crypto';
import type { Prisma } from '../../../generated/client';

/**
 * One local checkout binds to exactly one definition per installation: the
 * `(actor, device, installationGeneration, localWorkspaceId)` key is unique
 * across every instance state, including released ones. Converting a
 * Personal project into an organization project in place (CAN-3415) and
 * moving it back rebind the same checkout, so the binding that gives way
 * frees that key first (CAN-3417).
 *
 * A released binding (DETACHED or ACCESS_REVOKED) binds nothing, and a later
 * claim overwrites its `localWorkspaceId`, so giving way re-keys it to
 * {@link releasedLocalWorkspaceId}. The re-key is deterministic, so moving
 * back can find the Personal registration the organization took over.
 */

export interface LocalCheckout {
  actorUserId: number;
  deviceId: string;
  installationGeneration: number;
  localWorkspaceId: string;
}

/** The part of a transaction client the binding rules use. */
export interface CheckoutBindingClient {
  workspaceInstance: Pick<
    Prisma.TransactionClient['workspaceInstance'],
    'findUnique' | 'findMany' | 'update'
  >;
}

const LIVE_STATES = new Set(['CLAIMED', 'READY']);

const RELEASED_PREFIX = 'released_';

/** Whether `localWorkspaceId` is a released key rather than a checkout. */
export function isReleasedLocalWorkspaceId(localWorkspaceId: string): boolean {
  return localWorkspaceId.startsWith(RELEASED_PREFIX);
}

/**
 * The key a released binding of `trackedWorkspaceId` keeps for the checkout.
 * Desktop ids never contain `_`, so it cannot collide with a real checkout.
 */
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

/** A binding an organization claim takes the checkout from. */
export interface CheckoutTakeover {
  instanceId: number;
  /** Whether the binding is live, so taking it over releases it. */
  live: boolean;
  trackedWorkspaceId: number;
  checkout: LocalCheckout;
}

/**
 * The binding that must free the checkout for an organization claim of
 * `trackedWorkspaceId`, if any. A released binding always gives way. A live
 * binding gives way only when it is the member's own Personal catalog
 * registration: the organization takes the checkout, which drops it from the
 * Personal catalog listing. Any other live binding stays, and the unique key
 * still refuses the claim.
 */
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

/** Release the checkout from the binding it is taken over from. */
export async function applyCheckoutTakeover(
  tx: CheckoutBindingClient,
  takeover: CheckoutTakeover | null,
): Promise<void> {
  if (takeover === null) return;
  await giveWay(tx, takeover, takeover.checkout);
}

/**
 * Whether a Personal registration of `trackedWorkspaceId` may bind the
 * checkout. A released binding of another definition gives way; a live one
 * (the checkout is an organization project now) keeps it, and the
 * registration updates only its metadata.
 */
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

/**
 * After an organization instance of `trackedWorkspaceId` releases a checkout
 * (move back to Personal, a failed conversion rolled back, or a retried
 * claim that binds another checkout), hand the checkout back to the member's Personal registration it was taken from, if that
 * registration is still in the catalog.
 */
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

/** A binding as {@link findLentCheckouts} reads it. */
export interface InstallationBinding {
  id: number;
  trackedWorkspaceId: number;
  actorUserId: number;
  deviceId: string;
  installationGeneration: number;
  localWorkspaceId: string;
  state: 'CLAIMED' | 'READY' | 'DETACHED' | 'ACCESS_REVOKED';
}

/**
 * The checkout each released binding lent to a live binding of its
 * installation, by binding ID. The claim that took the checkout may hand it
 * back, and only the released key finds the binding then. The key is a
 * digest of the definition and the checkout, so a binding that changes
 * definitions must be re-keyed from the checkout this recovers. A released
 * binding whose checkout no live binding holds lends nothing.
 */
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

/**
 * The member's Personal registration a claim took `checkout` from, while it
 * is still in the catalog: its released binding carries the checkout's
 * deterministic released key.
 */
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
