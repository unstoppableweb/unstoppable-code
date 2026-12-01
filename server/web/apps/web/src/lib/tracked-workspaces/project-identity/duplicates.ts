import {
  isSameRepository,
  type RepoFingerprint,
} from '@canopy/protocol/memory-sync';
import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../../generated/client';
import { ProjectRedirectedError } from '../errors';
import {
  findLentCheckouts,
  releasedLocalWorkspaceId,
} from '../local-checkout-binding';
import { recordProjectLifecycleEvent } from './lifecycle-events';
import { moveProjectMemory } from './memory-hook';
import { repositoryFingerprint } from './repositories';

/*
 * One cloud project per Personal project (CAN-5189, contract section 21.6).
 * Every device used to register its own Personal row for the same checkout,
 * under its own random `personalCatalogId`. Rows that turn out to be the same
 * project are merged: the oldest keeps its ID, the others become redirects to
 * it, and their device bindings move over. Only single-repository Code
 * projects merge on their own (D7); a multi-repository project joins another
 * only when its user links it.
 */

const LIVE_INSTANCE_STATES = ['CLAIMED', 'READY'] as const;
const REDIRECT_HOPS_MAX = 8;

interface ProjectRef {
  id: number;
  externalId: string;
}

/**
 * Where a project ID leads: itself, or the end of its redirect chain. Null
 * when the chain loops or runs too long.
 */
export async function resolveRedirect(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<{ id: number; externalId: string; hops: number } | null> {
  const seen = new Set<number>();
  let id = trackedWorkspaceId;
  for (let hops = 0; hops <= REDIRECT_HOPS_MAX; hops++) {
    if (seen.has(id)) return null;
    seen.add(id);
    const row = await tx.trackedWorkspace.findUnique({
      where: { id },
      select: { id: true, externalId: true, redirectToId: true },
    });
    if (row === null) return null;
    if (row.redirectToId === null)
      return { id: row.id, externalId: row.externalId, hops };
    id = row.redirectToId;
  }
  return null;
}

/**
 * Throw the redirect when `projectExternalId` names one of the caller's own
 * Personal projects that now leads elsewhere: a merged duplicate (deleted,
 * so no access check would find it) or a project moved into an organization.
 * Any other ID is left to the caller's own not-found answer, so another
 * account's alias stays indistinguishable from an unknown ID.
 */
export async function refuseOwnPersonalRedirect(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  projectExternalId: string,
): Promise<void> {
  if (!isUuid(projectExternalId)) return;
  const alias = await tx.trackedWorkspace.findFirst({
    where: {
      externalId: projectExternalId,
      ownerType: 'USER',
      ownerUserId: actor.id,
      redirectToId: { not: null },
    },
    select: { id: true },
  });
  if (alias === null) return;
  const target = await resolveRedirect(tx, alias.id);
  if (target !== null && target.id !== alias.id)
    throw new ProjectRedirectedError(target.externalId);
}

/** One local checkout: an account's device installation and workspace. */
export interface CheckoutIdentity {
  actorUserId: number;
  deviceId: string;
  installationGeneration: number;
  localWorkspaceId: string;
}

/**
 * Two different checkouts of one device installation. One cloud project
 * holds one binding per installation, so they need two projects.
 */
function otherCheckoutOnInstallation(
  left: CheckoutIdentity,
  right: CheckoutIdentity,
): boolean {
  return (
    left.actorUserId === right.actorUserId &&
    left.deviceId === right.deviceId &&
    left.installationGeneration === right.installationGeneration &&
    left.localWorkspaceId !== right.localWorkspaceId
  );
}

/**
 * Whether another checkout of `checkout`'s installation holds a live binding
 * of the project, so this checkout could not claim it.
 */
export async function heldByAnotherCheckout(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
  checkout: CheckoutIdentity,
): Promise<boolean> {
  const held = await tx.workspaceInstance.findFirst({
    where: {
      trackedWorkspaceId,
      actorUserId: checkout.actorUserId,
      deviceId: checkout.deviceId,
      installationGeneration: checkout.installationGeneration,
      state: { in: [...LIVE_INSTANCE_STATES] },
      localWorkspaceId: { not: checkout.localWorkspaceId },
    },
    select: { id: true },
  });
  return held !== null;
}

/** Each project's live bindings, as checkouts. */
async function liveCheckouts(
  tx: Prisma.TransactionClient,
  trackedWorkspaceIds: readonly number[],
): Promise<Map<number, CheckoutIdentity[]>> {
  const instances = await tx.workspaceInstance.findMany({
    where: {
      trackedWorkspaceId: { in: [...trackedWorkspaceIds] },
      state: { in: [...LIVE_INSTANCE_STATES] },
    },
    select: {
      trackedWorkspaceId: true,
      actorUserId: true,
      deviceId: true,
      installationGeneration: true,
      localWorkspaceId: true,
    },
  });
  const checkouts = new Map(
    trackedWorkspaceIds.map((id): [number, CheckoutIdentity[]] => [id, []]),
  );
  for (const { trackedWorkspaceId, ...checkout } of instances)
    checkouts.get(trackedWorkspaceId)?.push(checkout);
  return checkouts;
}

interface RepositorySelection {
  selected: string[];
  dismissed: string[];
}

/**
 * Maps repository IDs a device chose on `from` to `target`'s repository
 * with the same identity (provider ID, else remote key), and `target`'s own
 * live IDs to themselves. An ID with no live counterpart is dropped.
 */
async function selectionTranslator(
  tx: Prisma.TransactionClient,
  from: number,
  target: number,
): Promise<(selection: RepositorySelection) => RepositorySelection> {
  const rows = await tx.trackedWorkspaceRepository.findMany({
    where: { trackedWorkspaceId: { in: [from, target] }, removedAt: null },
    select: {
      trackedWorkspaceId: true,
      externalId: true,
      remoteKey: true,
      host: true,
      ownerLogin: true,
      repoName: true,
      providerRepoId: true,
    },
    orderBy: [{ ordinal: 'asc' }, { id: 'asc' }],
  });
  const destination = rows.filter((row) => row.trackedWorkspaceId === target);
  const translations = new Map(
    destination.map((row) => [row.externalId, row.externalId]),
  );
  for (const row of rows) {
    if (row.trackedWorkspaceId !== from) continue;
    const fingerprint = repositoryFingerprint(row);
    if (fingerprint === null) continue;
    const match = destination.find((candidate) => {
      const other = repositoryFingerprint(candidate);
      return other !== null && isSameRepository(fingerprint, other);
    });
    if (match !== undefined) translations.set(row.externalId, match.externalId);
  }
  const translate = (ids: readonly string[]): string[] => [
    ...new Set(ids.flatMap((id) => translations.get(id) ?? [])),
  ];
  return (selection) => ({
    selected: translate(selection.selected),
    dismissed: translate(selection.dismissed),
  });
}

/**
 * One installation's selection when its live binding replaces the target's
 * released row for it: the union of both, where the live binding's own
 * choice wins a conflict (contract section 21.6, keep the newest).
 */
function mergeSelections(
  live: RepositorySelection,
  released: RepositorySelection,
): RepositorySelection {
  const selected = [
    ...new Set([...live.selected, ...released.selected]),
  ].filter((id) => !live.dismissed.includes(id));
  const dismissed = [
    ...new Set([...live.dismissed, ...released.dismissed]),
  ].filter((id) => !selected.includes(id));
  return { selected, dismissed };
}

const MOVING_INSTANCE_SELECT = {
  id: true,
  trackedWorkspaceId: true,
  actorUserId: true,
  deviceId: true,
  installationGeneration: true,
  localWorkspaceId: true,
  state: true,
  readyAt: true,
  detachedAt: true,
  selectedRepositoryIds: true,
  dismissedRepositoryIds: true,
} satisfies Prisma.WorkspaceInstanceSelect;

type MovingInstance = Prisma.WorkspaceInstanceGetPayload<{
  select: typeof MOVING_INSTANCE_SELECT;
}>;

/**
 * What a merge does with one of the duplicate's bindings: move it to the
 * target (with a lent binding's released key re-derived for the target),
 * let it replace the target's binding for its installation, or leave it.
 */
type InstanceMove =
  | { kind: 'move'; instance: MovingInstance; localWorkspaceId: string | null }
  | {
      kind: 'replace';
      instance: MovingInstance;
      into: MovingInstance;
      localWorkspaceId: string;
    }
  | { kind: 'stay'; instance: MovingInstance };

function isLive(instance: MovingInstance): boolean {
  return instance.state === 'CLAIMED' || instance.state === 'READY';
}

function sameInstallation(
  left: MovingInstance,
  right: MovingInstance,
): boolean {
  return (
    left.actorUserId === right.actorUserId &&
    left.deviceId === right.deviceId &&
    left.installationGeneration === right.installationGeneration
  );
}

/** Whether another binding of the installation already has `key`. */
async function keyTaken(
  tx: Prisma.TransactionClient,
  instance: MovingInstance,
  key: string,
  except: number | null,
): Promise<boolean> {
  const holder = await tx.workspaceInstance.findUnique({
    where: {
      actorUserId_deviceId_installationGeneration_localWorkspaceId: {
        actorUserId: instance.actorUserId,
        deviceId: instance.deviceId,
        installationGeneration: instance.installationGeneration,
        localWorkspaceId: key,
      },
    },
    select: { id: true },
  });
  return holder !== null && holder.id !== except;
}

/**
 * How `from`'s bindings move to `target`, or null when moving them would
 * leave a checkout nothing to come back to. A binding holds a checkout while
 * it is live, or while a live claim holds the checkout it lent (the claim may
 * hand it back, and the released key finds the binding). One project holds
 * one binding per installation, so two checkouts of one installation that
 * each have a binding cannot both move into it. A lent binding is re-keyed
 * for `target`, and when it replaces `target`'s binding for its installation
 * it does so as a live one would.
 */
async function planInstanceMoves(
  tx: Prisma.TransactionClient,
  from: number,
  target: number,
): Promise<InstanceMove[] | null> {
  const rows = await tx.workspaceInstance.findMany({
    where: { trackedWorkspaceId: { in: [from, target] } },
    select: MOVING_INSTANCE_SELECT,
  });
  const lent = await findLentCheckouts(tx, rows);
  const checkoutOf = (row: MovingInstance): string | null =>
    isLive(row) ? row.localWorkspaceId : (lent.get(row.id) ?? null);
  const moves: InstanceMove[] = [];
  for (const instance of rows) {
    if (instance.trackedWorkspaceId !== from) continue;
    const into = rows.find(
      (row) =>
        row.trackedWorkspaceId === target && sameInstallation(row, instance),
    );
    const checkout = checkoutOf(instance);
    const rekeyed =
      checkout === null || isLive(instance)
        ? null
        : releasedLocalWorkspaceId(target, checkout);
    if (into === undefined) {
      if (rekeyed !== null && (await keyTaken(tx, instance, rekeyed, null)))
        return null;
      moves.push({ kind: 'move', instance, localWorkspaceId: rekeyed });
      continue;
    }
    const held = checkoutOf(into);
    if (checkout === null || held === checkout) {
      // A live binding still takes the target's lent binding of its own
      // checkout; a binding that holds nothing, or that the target already
      // holds, stays with the duplicate.
      if (checkout !== null && isLive(instance) && !isLive(into))
        moves.push({
          kind: 'replace',
          instance,
          into,
          localWorkspaceId: instance.localWorkspaceId,
        });
      else moves.push({ kind: 'stay', instance });
      continue;
    }
    if (held !== null) return null;
    if (rekeyed !== null && (await keyTaken(tx, instance, rekeyed, into.id)))
      return null;
    moves.push({
      kind: 'replace',
      instance,
      into,
      localWorkspaceId: rekeyed ?? instance.localWorkspaceId,
    });
  }
  return moves;
}

/**
 * Apply `moves` from `from` to `target`, each moved binding's repository
 * selection re-keyed to `target`'s repositories. A binding that replaces the
 * target's binding for its installation unites both selections, its own
 * choice winning (contract section 21.6, keep the newest), and the
 * duplicate's row is released.
 */
async function applyInstanceMoves(
  tx: Prisma.TransactionClient,
  moves: readonly InstanceMove[],
  from: number,
  target: number,
  now: Date,
): Promise<void> {
  if (moves.length === 0) return;
  const translate = await selectionTranslator(tx, from, target);
  for (const move of moves) {
    if (move.kind === 'stay') continue;
    const { instance } = move;
    const moved = translate({
      selected: instance.selectedRepositoryIds,
      dismissed: instance.dismissedRepositoryIds,
    });
    if (move.kind === 'move') {
      await tx.workspaceInstance.update({
        where: { id: instance.id },
        data: {
          trackedWorkspaceId: target,
          ...(move.localWorkspaceId === null
            ? {}
            : { localWorkspaceId: move.localWorkspaceId }),
          selectedRepositoryIds: moved.selected,
          dismissedRepositoryIds: moved.dismissed,
          selectionRevision: { increment: 1 },
        },
      });
      continue;
    }
    const live = isLive(instance);
    if (live) {
      await tx.workspaceOperation.updateMany({
        where: { instanceId: instance.id, state: 'PENDING' },
        data: {
          state: 'CANCELLED',
          leaseExpiresAt: null,
          revision: { increment: 1 },
        },
      });
      await tx.workspaceInstance.update({
        where: { id: instance.id },
        data: {
          state: 'DETACHED',
          detachedAt: now,
          localWorkspaceId: releasedLocalWorkspaceId(
            from,
            instance.localWorkspaceId,
          ),
        },
      });
    }
    const selection = mergeSelections(
      moved,
      translate({
        selected: move.into.selectedRepositoryIds,
        dismissed: move.into.dismissedRepositoryIds,
      }),
    );
    await tx.workspaceInstance.update({
      where: { id: move.into.id },
      data: {
        state: instance.state,
        localWorkspaceId: move.localWorkspaceId,
        readyAt: instance.readyAt,
        detachedAt: live ? null : instance.detachedAt,
        bindingGeneration: { increment: 1 },
        selectedRepositoryIds: selection.selected,
        dismissedRepositoryIds: selection.dismissed,
        selectionRevision: { increment: 1 },
      },
    });
  }
}

/**
 * Make `duplicate` a redirect to `canonical`: it is deleted, every ID that
 * redirected to it now redirects to `canonical`, its bindings move over, the
 * owner's memory scope follows (D20), and its devices get `merged_duplicate`.
 * Refused (false, nothing changed) when its bindings cannot all move without
 * leaving a checkout nothing to come back to.
 */
export async function mergePersonalProject(
  tx: Prisma.TransactionClient,
  input: {
    userId: number;
    duplicate: ProjectRef;
    canonical: ProjectRef;
    at: Date;
  },
): Promise<boolean> {
  const { duplicate, canonical, at } = input;
  const moves = await planInstanceMoves(tx, duplicate.id, canonical.id);
  if (moves === null) return false;
  await tx.trackedWorkspace.update({
    where: { id: duplicate.id },
    data: { state: 'DELETED', deletedAt: at, redirectToId: canonical.id },
  });
  await tx.trackedWorkspace.updateMany({
    where: { redirectToId: duplicate.id },
    data: { redirectToId: canonical.id },
  });
  await applyInstanceMoves(tx, moves, duplicate.id, canonical.id, at);
  await moveProjectMemory(tx, {
    userId: input.userId,
    fromProjectId: duplicate.externalId,
    to: canonical,
    at,
  });
  await recordProjectLifecycleEvent(tx, {
    trackedWorkspaceId: duplicate.id,
    audienceUserId: input.userId,
    event: {
      type: 'merged_duplicate',
      fromProjectId: duplicate.externalId,
      toProjectId: canonical.externalId,
      at: at.toISOString(),
    },
  });
  return true;
}

interface MergeCandidate extends ProjectRef {
  repositories: RepoFingerprint[];
}

/** The candidates' live repository fingerprints, provider IDs included. */
async function withRepositories(
  tx: Prisma.TransactionClient,
  projects: readonly ProjectRef[],
): Promise<MergeCandidate[]> {
  const rows = await tx.trackedWorkspaceRepository.findMany({
    where: {
      trackedWorkspaceId: { in: projects.map((project) => project.id) },
      removedAt: null,
    },
    select: {
      trackedWorkspaceId: true,
      remoteKey: true,
      host: true,
      ownerLogin: true,
      repoName: true,
      providerRepoId: true,
    },
  });
  return projects.map((project) => ({
    ...project,
    repositories: rows.flatMap((row) => {
      if (row.trackedWorkspaceId !== project.id) return [];
      const fingerprint = repositoryFingerprint(row);
      return fingerprint === null ? [] : [fingerprint];
    }),
  }));
}

/**
 * Whether two repository lists name the same repositories, by the identity
 * matching uses (`isSameRepository`): a provider ID, when both have one,
 * decides; a remote key alone can be reused by another repository.
 */
export function sameRepositorySet(
  left: readonly RepoFingerprint[],
  right: readonly RepoFingerprint[],
): boolean {
  const covers = (
    from: readonly RepoFingerprint[],
    to: readonly RepoFingerprint[],
  ): boolean => from.every((a) => to.some((b) => isSameRepository(a, b)));
  return (
    left.length === right.length && covers(left, right) && covers(right, left)
  );
}

function sameRepositories(
  left: readonly RepoFingerprint[],
  right: readonly RepoFingerprint[],
): boolean {
  return left.length > 0 && sameRepositorySet(left, right);
}

/**
 * Merge the user's live single-repository Code projects that share
 * `fingerprintDigest` into the oldest one with the same repositories.
 *
 * Only a project with a live binding takes part. One with none is waiting
 * for its checkout's first claim, or lent its checkout to a claim that may
 * still hand it back, and merging it either way could leave that checkout
 * with no project it can claim. `pending` is the checkout about to claim a
 * project a create just made. Two projects bound to two checkouts of one
 * device installation stay apart. Projects whose provider IDs differ never
 * merge, and one without a provider ID that could be either of two such
 * projects stays on its own. Returns how many merged.
 */
export async function mergePersonalDuplicates(
  tx: Prisma.TransactionClient,
  input: {
    userId: number;
    fingerprintDigest: string;
    at: Date;
    pending?: { trackedWorkspaceId: number; checkout: CheckoutIdentity };
  },
): Promise<number> {
  const projects = await tx.trackedWorkspace.findMany({
    where: {
      ownerType: 'USER',
      ownerUserId: input.userId,
      state: 'ACTIVE',
      kind: 'CODE',
      topology: 'SINGLE_REPO',
      redirectToId: null,
      fingerprintDigest: input.fingerprintDigest,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, externalId: true },
    take: 100,
  });
  const candidates = await withRepositories(tx, projects);
  const checkouts = await liveCheckouts(
    tx,
    projects.map((project) => project.id),
  );
  if (input.pending !== undefined)
    checkouts
      .get(input.pending.trackedWorkspaceId)
      ?.push(input.pending.checkout);
  const ambiguous = (project: MergeCandidate): boolean => {
    const same = candidates.filter(
      (other) =>
        other !== project &&
        sameRepositories(other.repositories, project.repositories),
    );
    return same.some((left) =>
      same.some(
        (right) => !sameRepositories(left.repositories, right.repositories),
      ),
    );
  };
  const canonicals: MergeCandidate[] = [];
  let merged = 0;
  for (const project of candidates) {
    const own = checkouts.get(project.id) ?? [];
    if (own.length === 0 || ambiguous(project)) continue;
    const canonical = canonicals.find((other) =>
      sameRepositories(other.repositories, project.repositories),
    );
    if (canonical === undefined) {
      canonicals.push(project);
      continue;
    }
    const held = checkouts.get(canonical.id) ?? [];
    if (
      own.some((checkout) =>
        held.some((other) => otherCheckoutOnInstallation(checkout, other)),
      )
    )
      continue;
    if (
      !(await mergePersonalProject(tx, {
        userId: input.userId,
        duplicate: project,
        canonical,
        at: input.at,
      }))
    )
      continue;
    held.push(...own);
    merged += 1;
  }
  return merged;
}

/** Every duplicate group of one user's Personal projects, merged (the job). */
export async function mergeAllPersonalDuplicates(
  tx: Prisma.TransactionClient,
  userId: number,
  at: Date,
): Promise<number> {
  const groups = await tx.trackedWorkspace.groupBy({
    by: ['fingerprintDigest'],
    where: {
      ownerType: 'USER',
      ownerUserId: userId,
      state: 'ACTIVE',
      kind: 'CODE',
      topology: 'SINGLE_REPO',
      redirectToId: null,
      fingerprintDigest: { not: null },
    },
    _count: { _all: true },
  });
  let merged = 0;
  for (const group of groups) {
    if (group.fingerprintDigest === null || group._count._all < 2) continue;
    merged += await mergePersonalDuplicates(tx, {
      userId,
      fingerprintDigest: group.fingerprintDigest,
      at,
    });
  }
  return merged;
}
