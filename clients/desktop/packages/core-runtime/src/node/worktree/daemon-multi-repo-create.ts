/*
 * A multi-repository worktree create on core-daemon (CAN-10304 C1b): the
 * checks before the reservation (phase A), the reservation's checkouts and
 * the member checkouts `runMultiRepoCreation` adds. Daemon-only: Electron
 * main keeps its own path in worktree-service.ts until C2 routes it here.
 *
 * Every reservation, plan and recorded-checkout site below follows these
 * rules and names the one it uses. #14365 (repair on the daemon) lost most of
 * its review rounds where two sites disagreed on one of them.
 *
 * M1 Member provenance. Members, their repository paths and their groups
 *    come only from the daemon's own record of the project (its configured
 *    members), never from a request. `includedRepoIds` only filters
 *    configured members: a repeated or unknown id is refused before any
 *    effect.
 * M2 Group ownership. Members sharing a repository share one checkout per
 *    worktree (Git refuses one branch in two worktrees of a repository). The
 *    owner is the first member in config order across every configured
 *    member, not just the included ones, and the checkout's folder is
 *    `repos/<ownerId>` (`includedMemberCheckouts`). A value keyed by member
 *    id is read from the owner, then the group's included members in config
 *    order (`groupValue`), and copied back to every included member
 *    (`fanOutToGroupMembers`).
 * R1 Repositories. A checkout's recorded repository is the one the worker's
 *    `worker.git.worktree.add` resolves it from: a member group's owner's
 *    configured path text (`group.repoPath`), whose reference root the worker
 *    resolves at the add. The plan's member checkout carries the group's first *included*
 *    member's text (`repoPathText`), as the desktop's does: the two name one
 *    repository under `sameRepositoryPath`, the grouping rule, so anything
 *    comparing them must use it. The reservation's `creation.checkouts`, the
 *    probes and the plan's targets all take them from
 *    `PreparedMultiRepoCreate`, so create, the add and a later repair agree.
 *    The daemon serves only a project without a source repository (and a
 *    new branch in a non-empty selection): its root is an empty folder and
 *    records no checkout.
 */
import { appendBranchSuffix } from '../git/branch-writes';
import {
  includedMemberCheckouts,
  sameRepositoryPath,
  type MemberCheckoutRepo,
} from '../workspace/member-checkouts';
import {
  refuseWorktreeCreation,
  type MultiRepoCheckout,
  type MultiRepoMemberCheckout,
  type WorktreeCreateBase,
} from './create-orchestration';

/** A configured member, as the daemon's record of the project holds it (M1). */
export interface MultiRepoMember extends MemberCheckoutRepo {
  readonly name: string;
}

/** A checkout the create makes: one per repository its included members use (M2). */
export interface IncludedCheckoutGroup<Member extends MultiRepoMember> {
  /** The owner's id across every configured member: the folder under `repos/`. */
  readonly dirName: string;
  /** The owner's configured repository path text (R1). */
  readonly repoPath: string;
  /** The group's included members in config order; never empty. */
  readonly members: readonly [Member, ...Member[]];
}

/**
 * The Git checks phase A runs before the reservation. Each refuses with a
 * typed `WorktreeCreationRefusedError` as the desktop's does. The daemon
 * binds them to worker reads under the call's caller. None is a keyed
 * attempt's first effect, fetches included: the desktop gives admission a
 * no-op `beforeEffects` (worktree-service.ts `creationPreparationAttempt`),
 * so a refusal here frees the key. The first effect is the metadata claim.
 */
export interface MultiRepoPhaseAGit {
  /** Refuses a branch name that is invalid or taken in any probed repository. */
  assertCreatable(
    probes: readonly MultiRepoProbe[],
    branch: string,
  ): Promise<void>;
  /**
   * Refuses an existing branch that no probed repository has, locally or on
   * origin after a fetch, or that one of them has checked out. Answers
   * whether each probe has it, by probe id.
   */
  assertExistingUsable(
    probes: readonly MultiRepoProbe[],
    branch: string,
  ): Promise<ReadonlyMap<string, boolean>>;
  resolveBase(
    probe: MultiRepoProbe,
    baseBranch: string,
  ): Promise<WorktreeCreateBase>;
  /**
   * Whether a new branch of this name could be created in the probe's
   * repository: a valid name, no local branch, no hierarchy conflict (the
   * host's `isBranchNameAvailable`; origin is not consulted).
   */
  isNameAvailable(probe: MultiRepoProbe, branch: string): Promise<boolean>;
}

export interface MultiRepoCreateInput<Member extends MultiRepoMember> {
  readonly workspaceId: string;
  /** Every configured member, in config order (M1). */
  readonly configuredRepos: readonly Member[];
  readonly includedRepoIds?: readonly string[];
  /** The explicit new branch; null is the default name. */
  readonly explicitBranch: string | null;
  /** The existing branch each member checks out where it has it. */
  readonly existingBranch: string | null;
  /** One base branch for every repository; null is each one's default. */
  readonly baseBranch: string | null;
}

/** One repository a check probes: a group owner's (R1). */
export interface MultiRepoProbe {
  readonly repoId: string;
  readonly repoPath: string;
}

export interface PreparedMultiRepoCreate<Member extends MultiRepoMember> {
  readonly includedRepos: readonly Member[];
  readonly groups: readonly IncludedCheckoutGroup<Member>[];
  /** One per group (its owner's path). */
  readonly probes: readonly MultiRepoProbe[];
  /** The explicit new branch; null is the default name. */
  readonly explicitBranch: string | null;
  /** The existing branch each member checks out where it has it. */
  readonly existingBranch: string | null;
  /** CAN-10719: whether each probe had the existing branch, by probe id. */
  readonly existingBranchFound: ReadonlyMap<string, boolean> | null;
  /** By member id, fanned out to every group member (M2). */
  readonly baseResolutions: Readonly<Record<string, WorktreeCreateBase>> | null;
  readonly trackedRepoBaseBranches?: Readonly<Record<string, string>>;
}

/**
 * The included members (M1): every configured member, or the selection.
 * A repeated or unknown id is refused, as is a project with no members and
 * no selection.
 */
export function selectIncludedRepos<Member extends MultiRepoMember>(
  workspaceId: string,
  configuredRepos: readonly Member[],
  includedRepoIds: readonly string[] | undefined,
): readonly Member[] {
  if (includedRepoIds === undefined) {
    if (configuredRepos.length === 0)
      refuseWorktreeCreation(
        'unsupported-workspace',
        'Cannot create worktree: project has no repos.',
      );
    return configuredRepos;
  }
  const requested = new Set(includedRepoIds);
  if (requested.size !== includedRepoIds.length)
    refuseWorktreeCreation(
      'invalid-repository-selection',
      'Cannot create worktree: duplicate included repo ids.',
    );
  for (const repoId of includedRepoIds)
    if (!configuredRepos.some((repo) => repo.id === repoId))
      refuseWorktreeCreation(
        'invalid-repository-selection',
        `Cannot create worktree: included repo ${repoId} is not in the project.`,
      );
  return configuredRepos.filter((repo) => requested.has(repo.id));
}

/** The checkouts the included members use, owned across every configured member (M2). */
export function includedCheckoutGroups<Member extends MultiRepoMember>(
  configuredRepos: readonly Member[],
  includedRepos: readonly Member[],
): IncludedCheckoutGroup<Member>[] {
  const byId = new Map(includedRepos.map((repo) => [repo.id, repo]));
  return includedMemberCheckouts(configuredRepos, byId.keys()).flatMap(
    (group) => {
      const [first, ...rest] = group.memberIds.flatMap((id) => {
        const repo = byId.get(id);
        return repo ? [repo] : [];
      });
      return first
        ? [
            {
              dirName: group.dirName,
              repoPath: group.repoPath,
              members: [first, ...rest],
            },
          ]
        : [];
    },
  );
}

function ownValue<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

/** The first value the group's owner folder, then its included members, carries (M2). */
export function groupValue<T>(
  group: IncludedCheckoutGroup<MultiRepoMember>,
  valueOf: (repoId: string) => T | undefined,
): T | undefined {
  for (const id of [group.dirName, ...group.members.map((repo) => repo.id)]) {
    const value = valueOf(id);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Copies each group's value to every included member of the group (M2). */
export function fanOutToGroupMembers<T>(
  byRepoId: Readonly<Record<string, T>>,
  groups: readonly IncludedCheckoutGroup<MultiRepoMember>[],
): Record<string, T> {
  const result: Record<string, T> = { ...byRepoId };
  for (const group of groups) {
    const value = groupValue(group, (id) => ownValue(byRepoId, id));
    if (value === undefined) continue;
    for (const repo of group.members) result[repo.id] = value;
  }
  return result;
}

/**
 * `Promise.all` that settles every branch before it answers, rejecting with
 * the first rejection, as the desktop's `settleAll`: no started Git (a fetch,
 * a probe) outlives the call that owns it.
 */
async function settleAll<T>(values: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(values);
  const failed = settled.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failed) throw failed.reason;
  return settled.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
}

/** Resolves each probe's base. */
async function resolveBases(
  git: MultiRepoPhaseAGit,
  probes: readonly MultiRepoProbe[],
  baseBranch: string,
): Promise<Record<string, WorktreeCreateBase>> {
  const resolved = await settleAll(
    probes.map(
      async (probe) =>
        [probe.repoId, await git.resolveBase(probe, baseBranch)] as const,
    ),
  );
  return Object.fromEntries(resolved);
}

/**
 * Phase A of a multi-repository create: read-only, before the reservation,
 * in the desktop's order. Every refusal is typed, so a keyed attempt frees
 * its key.
 */
export async function prepareMultiRepoCreate<Member extends MultiRepoMember>(
  input: MultiRepoCreateInput<Member>,
  git: MultiRepoPhaseAGit,
): Promise<PreparedMultiRepoCreate<Member>> {
  const includedRepos = selectIncludedRepos(
    input.workspaceId,
    input.configuredRepos,
    input.includedRepoIds,
  );
  const groups = includedCheckoutGroups(input.configuredRepos, includedRepos);
  // One probe per checkout: members sharing a repository probe it once (M2, R1).
  const probes: MultiRepoProbe[] = groups.map((group) => ({
    repoId: group.members[0].id,
    repoPath: group.repoPath,
  }));
  const { explicitBranch, existingBranch, baseBranch } = input;
  if (explicitBranch) await git.assertCreatable(probes, explicitBranch);
  // INTENTIONAL DIVERGENCE (CAN-10717 slice 2): without a source, the
  // desktop checks the branch nowhere up front, so a member that lacks it
  // creates it and one that has it checked out fails after the reservation
  // (CAN-10709). The daemon refuses both before the key.
  const existingBranchFound = existingBranch
    ? await git.assertExistingUsable(probes, existingBranch)
    : null;
  const baseResolutions =
    baseBranch === null
      ? null
      : fanOutToGroupMembers(
          await resolveBases(git, probes, baseBranch),
          groups,
        );
  const trackedRepoBaseBranches = baseResolutions
    ? Object.fromEntries(
        Object.entries(baseResolutions).map(([repoId, resolution]) => [
          repoId,
          resolution.trackedBranch,
        ]),
      )
    : undefined;
  return {
    includedRepos,
    groups,
    probes,
    explicitBranch,
    existingBranch,
    existingBranchFound,
    baseResolutions,
    ...(trackedRepoBaseBranches ? { trackedRepoBaseBranches } : {}),
  };
}

/** Where the create puts each checkout; the daemon's path policy supplies them. */
export interface MultiRepoCheckoutPaths {
  root(displayName: string): string;
  group(displayName: string, dirName: string): string;
}

/** The reservation's `creation.checkouts` (R1): each group's. */
export function reservationCheckouts(
  prepared: PreparedMultiRepoCreate<MultiRepoMember>,
  displayName: string,
  paths: MultiRepoCheckoutPaths,
): { repositoryPath: string; checkoutPath: string }[] {
  return prepared.groups.map((group) => ({
    repositoryPath: group.repoPath,
    checkoutPath: paths.group(displayName, group.dirName),
  }));
}

/** Whether a default branch name is free in every probed repository. */
export async function nameFreeInEveryRepository(
  git: Pick<MultiRepoPhaseAGit, 'isNameAvailable'>,
  probes: readonly MultiRepoProbe[],
  name: string,
): Promise<boolean> {
  const free = await settleAll(
    probes.map((probe) => git.isNameAvailable(probe, name)),
  );
  return free.every(Boolean);
}

/**
 * The `sharedAvailableName` branch fact: `name`, or `name-2` up to
 * `name-100`, the first `isFree` in every target; null when none is, or with
 * no targets. Phase B passes the reserved worktree's targets.
 */
export async function sharedAvailableBranchName<Target>(
  targets: readonly Target[],
  name: string,
  isFree: (target: Target, candidate: string) => Promise<boolean>,
): Promise<string | null> {
  if (targets.length === 0) return null;
  const freeEverywhere = async (candidate: string): Promise<boolean> =>
    (await settleAll(targets.map((target) => isFree(target, candidate)))).every(
      Boolean,
    );
  if (await freeEverywhere(name)) return name;
  for (let i = 2; i <= 100; i += 1) {
    const candidate = appendBranchSuffix(name, i);
    if (await freeEverywhere(candidate)) return candidate;
  }
  return null;
}

/** A checkout's base, as the desktop's `startPointOf` gives it, by member id. */
function checkoutBase(
  prepared: PreparedMultiRepoCreate<MultiRepoMember>,
  repoId: string,
): Pick<MultiRepoCheckout, 'base'> {
  const resolution = prepared.baseResolutions?.[repoId];
  return resolution?.startPoint
    ? {
        base: {
          startPoint: resolution.startPoint,
          trackingRef: resolution.trackingRef,
        },
      }
    : {};
}

/**
 * The plan's member checkouts, one per group in config order (M2). Each
 * carries the group's first included member's path text (R1).
 */
export function multiRepoMemberCheckouts(
  prepared: PreparedMultiRepoCreate<MultiRepoMember>,
  workspaceId: string,
  worktreeId: string,
): MultiRepoMemberCheckout[] {
  return prepared.groups.map((group) => {
    const firstIncluded = group.members[0];
    return {
      target: { workspaceId, worktreeId, repoId: group.dirName },
      name: firstIncluded.name,
      repoPathText: firstIncluded.repoPath,
      memberIds: group.members.map((member) => member.id),
      ...checkoutBase(prepared, firstIncluded.id),
      ...(prepared.existingBranchFound && {
        existingBranchFound:
          prepared.existingBranchFound.get(firstIncluded.id) === true,
      }),
    };
  });
}

/**
 * The branches a cancelled multi-repo create deletes: each checkout group's
 * branch once (M2: members of a group share it), only where this attempt's
 * add created the branch. `createdTargets` maps those checkouts' target ids
 * (a group's `dirName`) to the commit each add made its branch at; the
 * daemon's add records a target when its mode creates a branch and the worker
 * answered that commit. The create only makes new branches, so one an add
 * didn't create predates it and is kept. Each entry carries its `tip`: the
 * delete runs only while the branch still points there (CAN-10710).
 */
export function cancelledCreateBranches(
  prepared: PreparedMultiRepoCreate<MultiRepoMember>,
  createdRepoBranches: ReadonlyMap<string, string>,
  createdTargets: ReadonlyMap<string, string>,
): {
  /** The checkout's target id: a group's `dirName`. */
  readonly repoId: string;
  readonly repoPath: string;
  readonly branchName: string;
  /** The commit the group's add made the branch at. */
  readonly tip: string;
}[] {
  const branches: {
    repoId: string;
    repoPath: string;
    branchName: string;
    tip: string;
  }[] = [];
  for (const group of prepared.groups) {
    const tip = createdTargets.get(group.dirName);
    if (tip === undefined) continue;
    const branchName = groupValue(group, (id) => createdRepoBranches.get(id));
    if (
      branchName &&
      !branches.some(
        (listed) =>
          listed.branchName === branchName &&
          sameRepositoryPath(listed.repoPath, group.repoPath),
      )
    )
      branches.push({
        repoId: group.dirName,
        repoPath: group.repoPath,
        branchName,
        tip,
      });
  }
  return branches;
}
