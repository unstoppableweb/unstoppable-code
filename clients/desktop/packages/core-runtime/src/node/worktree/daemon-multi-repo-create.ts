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

export interface MultiRepoMember extends MemberCheckoutRepo {
  readonly name: string;
}

export interface IncludedCheckoutGroup<Member extends MultiRepoMember> {
  readonly dirName: string;
  readonly repoPath: string;
  readonly members: readonly [Member, ...Member[]];
}

export interface MultiRepoPhaseAGit {
  assertCreatable(
    probes: readonly MultiRepoProbe[],
    branch: string,
  ): Promise<void>;
  assertExistingUsable(
    probes: readonly MultiRepoProbe[],
    branch: string,
  ): Promise<ReadonlyMap<string, boolean>>;
  resolveBase(
    probe: MultiRepoProbe,
    baseBranch: string,
  ): Promise<WorktreeCreateBase>;
  isNameAvailable(probe: MultiRepoProbe, branch: string): Promise<boolean>;
}

export interface MultiRepoCreateInput<Member extends MultiRepoMember> {
  readonly workspaceId: string;
  readonly configuredRepos: readonly Member[];
  readonly includedRepoIds?: readonly string[];
  readonly explicitBranch: string | null;
  readonly existingBranch: string | null;
  readonly baseBranch: string | null;
}

export interface MultiRepoProbe {
  readonly repoId: string;
  readonly repoPath: string;
  readonly name: string;
}

export interface PreparedMultiRepoCreate<Member extends MultiRepoMember> {
  readonly includedRepos: readonly Member[];
  readonly groups: readonly IncludedCheckoutGroup<Member>[];
  readonly probes: readonly MultiRepoProbe[];
  readonly explicitBranch: string | null;
  readonly existingBranch: string | null;
  readonly existingBranchFound: ReadonlyMap<string, boolean> | null;
  readonly baseResolutions: Readonly<Record<string, WorktreeCreateBase>> | null;
  readonly trackedRepoBaseBranches?: Readonly<Record<string, string>>;
}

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
  const probes: MultiRepoProbe[] = groups.map((group) => ({
    repoId: group.members[0].id,
    repoPath: group.repoPath,
    name: group.members[0].name,
  }));
  const { explicitBranch, existingBranch, baseBranch } = input;
  if (explicitBranch) await git.assertCreatable(probes, explicitBranch);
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

export interface MultiRepoCheckoutPaths {
  root(displayName: string): string;
  group(displayName: string, dirName: string): string;
}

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

export function cancelledCreateBranches(
  prepared: PreparedMultiRepoCreate<MultiRepoMember>,
  createdRepoBranches: ReadonlyMap<string, string>,
  createdTargets: ReadonlyMap<string, string>,
): {
  readonly repoId: string;
  readonly repoPath: string;
  readonly branchName: string;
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
