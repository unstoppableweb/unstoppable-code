import { isNativeError } from 'node:util/types';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { AppErrorCode } from '@canopy/protocol/app-errors';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import { IdentifierValidationError } from '../identifiers';
import {
  includedMemberCheckouts,
  sameRepositoryPath,
  type MemberCheckoutRepo,
} from '../workspace/member-checkouts';
import type { W5KeyedAttempt } from '../w5/keyed-operation';
import type {
  ReservedWorktreeTarget,
  W5LifecycleDecisionPort,
  W5LifecycleTypes,
  WorktreeCreationPromoteDecision,
  WorktreeCreationReservationOutcome,
} from '../w5/lifecycle-ports';

export type WorktreeCreationRefusal =
  | 'branch-reserved'
  | 'invalid-branch-name'
  | 'branch-not-found'
  | 'branch-checked-out'
  | 'base-not-found'
  | 'base-task-detached'
  | 'checkout-reserved'
  | 'read-only-scope'
  | 'invalid-selection'
  | 'unsupported-workspace'
  | 'invalid-repository-selection'
  | 'configuration-unavailable'
  | 'bot-work-limit'
  | 'bot-work-limit-unreadable'
  | 'origin-unchecked';

const PRESENTED_REFUSALS: Readonly<
  Partial<Record<WorktreeCreationRefusal, AppErrorCode>>
> = {
  'invalid-branch-name': 'input.worktree_branch_name_invalid',
  'branch-reserved': 'external.worktree_branch_name_taken',
  'branch-checked-out': 'external.worktree_branch_in_use',
  'branch-not-found': 'external.worktree_branch_not_found',
  'base-not-found': 'external.worktree_branch_not_found',
  'bot-work-limit': 'external.bot_work_limit',
  'bot-work-limit-unreadable': 'external.bot_work_limit_unreadable',
  'origin-unchecked': 'external.worktree_origin_unchecked',
};

export class WorktreeCreationRefusedError extends Error {
  readonly checkoutPath?: string;
  declare readonly cause?: unknown;

  constructor(
    readonly reason: WorktreeCreationRefusal,
    message: string,
    options?: { checkoutPath?: string; cause?: unknown },
  ) {
    super(message);
    this.checkoutPath = options?.checkoutPath;
    const code = PRESENTED_REFUSALS[reason];
    if (code !== undefined) classifyError(this, code);
    if (options?.cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        writable: true,
        configurable: true,
      });
  }
}

export function refuseWorktreeCreation(
  reason: WorktreeCreationRefusal,
  message: string,
): never {
  throw new WorktreeCreationRefusedError(reason, message);
}

export function isWorktreeCreationPreEffectRefusal(error: unknown): boolean {
  return (
    error instanceof WorktreeCreationRefusedError ||
    error instanceof IdentifierValidationError
  );
}

export interface WorktreeCreationKeyedFields {
  workspaceId: string;
  branchName?: string;
  existingBranch?: string;
  existingBranchRepoPaths?: readonly string[];
  suggestedBranch?: string;
  baseBranch?: string;
  baseBranchIsQualified?: true;
  baseWorktreeId?: string;
  baseBranchesByRepo?: Record<string, string>;
  includedRepoIds?: readonly string[];
  sidebarItemGroupId?: string;
  allowBaseBranchNetwork?: boolean;
  repairWorkspaceRoot?: boolean;
  restoreClaudeMd?: boolean;
  startPostCreateSetup?: boolean;
  seedPanelLayoutMode?: boolean;
  surfaceNeedsRepairInResponse?: boolean;
  deferGitSetup?: boolean;
  defaultBranchNaming?: 'worktree-id';
  claimedWorktreeId?: string;
  claimedWorktreeName?: string;
}

export function worktreeCreationKeyedRequest(
  options: WorktreeCreationKeyedFields,
  workspaceKind: 'single-repo' | 'multi-repo',
): Record<string, unknown> {
  return {
    workspaceId: options.workspaceId,
    workspaceKind,
    branchName: options.branchName,
    existingBranch: options.existingBranch,
    existingBranchRepoPaths: options.existingBranchRepoPaths,
    suggestedBranch: options.suggestedBranch,
    baseBranch: options.baseBranch,
    baseBranchIsQualified: options.baseBranchIsQualified,
    baseWorktreeId: options.baseWorktreeId,
    baseBranchesByRepo: options.baseBranchesByRepo,
    includedRepoIds: options.includedRepoIds,
    sidebarItemGroupId: options.sidebarItemGroupId,
    allowBaseBranchNetwork: options.allowBaseBranchNetwork,
    repairWorkspaceRoot: options.repairWorkspaceRoot,
    restoreClaudeMd: options.restoreClaudeMd,
    startPostCreateSetup: options.startPostCreateSetup,
    seedPanelLayoutMode: options.seedPanelLayoutMode,
    surfaceNeedsRepairInResponse: options.surfaceNeedsRepairInResponse,
    deferGitSetup: options.deferGitSetup,
    defaultBranchNaming: options.defaultBranchNaming,
    claimedWorktreeId: options.claimedWorktreeId,
    claimedWorktreeName: options.claimedWorktreeName,
  };
}

export type WorktreeCreationPhase =
  | 'reserved'
  | 'git-setup'
  | 'source-root-repair'
  | 'git-ready';

export interface WorktreeCreateTypes extends W5LifecycleTypes {
  readonly worktree: {
    readonly branchName: string;
    readonly createdAt: string;
  };
  readonly creationPhase: WorktreeCreationPhase;
}

export interface WorktreeCreateTarget {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}

export interface WorktreeClaim {
  readonly worktreeId: string;
  readonly displayName: string;
}

export interface WorktreeCreateBase {
  readonly trackedBranch: string;
  readonly startPoint: string;
  readonly trackingRef?: string;
}

export type WorktreeCreateAddMode =
  | {
      readonly kind: 'startPoint';
      readonly startPoint: string;
      readonly trackingRef?: string;
    }
  | {
      readonly kind: 'existingBranch';
      readonly namespace?: 'local' | 'origin';
    };

export type WorktreeCreateStorageFailure =
  | 'overloaded'
  | 'authority-unreachable'
  | 'unreadable';

export type WorktreeCreateDecisions<T extends WorktreeCreateTypes> = Pick<
  W5LifecycleDecisionPort<T>,
  | 'applyWorktreeCreationReservation'
  | 'applyReservedWorktreeRecord'
  | 'applyWorktreeSetupRecord'
  | 'applyReservedWorktreeRemoval'
>;

export interface WorktreeCreateTakenNames {
  readonly listedWorktreeIds: ReadonlySet<string>;
  readonly listedNames: readonly string[];
  readonly reservedNames: Iterable<string>;
}

export interface WorktreeClaimRequest {
  readonly candidateNames: Set<string>;
  readonly preferredWorktreeId?: string;
  readonly claimedName?: string;
  readonly restoreWorktreeId?: string;
  readonly captureIdentity: boolean;
}

export interface WorktreeCreateClaimPort<C extends WorktreeClaim> {
  readTaken(): Promise<WorktreeCreateTakenNames>;
  isClaimableName(name: string): boolean;
  claim(request: WorktreeClaimRequest, onAcquired: () => void): Promise<C>;
  remove(claim: C): Promise<void>;
  removeEmpty(claim: C): Promise<void>;
  removeIfUnregistered(claim: C): Promise<void>;
}

export interface WorktreeCreateRowPort<
  T extends WorktreeCreateTypes,
  C extends WorktreeClaim,
> {
  build(claim: C): Promise<T['worktree'] | 'occupied'>;
  isCandidateUsable?(displayName: string): Promise<boolean>;
}

export interface WorktreeCreateReservationStep {
  commit(
    reserve: () => Promise<WorktreeCreationReservationOutcome>,
  ): Promise<WorktreeCreationReservationOutcome>;
  writeStarted(): boolean;
  isLocalSandboxRefusal(error: unknown): boolean;
}

export interface WorktreeCreateReservationPorts<
  T extends WorktreeCreateTypes,
  C extends WorktreeClaim,
> {
  claim: WorktreeCreateClaimPort<C>;
  row: WorktreeCreateRowPort<T, C>;
  step: WorktreeCreateReservationStep;
  decisions: Pick<
    WorktreeCreateDecisions<T>,
    'applyWorktreeCreationReservation'
  >;
}

export interface WorktreeCreateGitPort {
  add(
    target: WorktreeCreateTarget,
    branch: string,
    mode?: WorktreeCreateAddMode,
  ): Promise<string>;
}

export interface WorktreeCreateBranchFacts {
  suggestedExists(
    target: WorktreeCreateTarget,
    branch: string,
  ): Promise<boolean>;
  assertCreatable(
    targets: readonly WorktreeCreateTarget[],
    branch: string,
  ): Promise<void>;
  existsAfterFetch(
    target: WorktreeCreateTarget,
    branch: string,
  ): Promise<BranchFactsAfterFetch>;
  sharedAvailableName(
    targets: readonly WorktreeCreateTarget[],
    name: string,
  ): Promise<string | null>;
  reresolveExactBase(target: WorktreeCreateTarget): Promise<WorktreeCreateBase>;
}

export interface WorktreeCreateCheckoutDirs {
  prepareParent(target: WorktreeCreateTarget): Promise<void>;
  createEmptyRoot(target: WorktreeCreateTarget): Promise<void>;
}

export interface WorktreeCreateRootFiles<Issue> {
  validate(target: WorktreeCreateTarget): Promise<Issue[]>;
  repair(
    target: WorktreeCreateTarget,
    restoreClaudeMd: boolean,
  ): Promise<Issue[]>;
}

export interface WorktreeCreateFailure<T extends WorktreeCreateTypes> {
  readonly error: Error;
  readonly healthIssue: T['healthIssue'];
  readonly storageUnavailable: boolean;
  readonly storageFailure?: WorktreeCreateStorageFailure;
}

export interface WorktreeCreateLifecyclePort<
  T extends WorktreeCreateTypes,
  Response,
  Issue = never,
> {
  shouldContinue(): Promise<boolean>;
  cancelled(
    createdBranchName: string | null,
    createdRepoBranches?: ReadonlyMap<string, string>,
  ): Promise<void>;
  afterCheckout(): Promise<void>;
  deferCodeGraphRefresh(): (() => void) | undefined;
  beforeGitReady(branchName: string): Promise<void>;
  beginReadyProjection(): (() => void) | undefined;
  ready(event: {
    branchName: string;
    releaseCodeGraphRefresh: () => void;
    endReadyProjection: () => void;
  }): Promise<'cancelled' | { started: boolean }>;
  failed(failure: WorktreeCreateFailure<T>): void;
  failureHealthIssue(error: Error): T['healthIssue'];
  storageFailure(error: unknown): WorktreeCreateStorageFailure | undefined;
  isStorageUnavailable(error: unknown): boolean;
  schedule(
    setup: () => Promise<string | null | typeof WORKTREE_CREATE_NEEDS_REPAIR>,
  ): void;
  respond(result: {
    branchName: string;
    setupPhase?: 'git-pending';
    trackedBaseBranch?: string;
    trackedRepoBaseBranches?: Readonly<Record<string, string>>;
    needsRepair?: WorktreeCreateNeedsRepair<Issue>;
  }): Promise<Response>;
  needsRepair?(event: WorktreeCreateNeedsRepair<Issue>): boolean;
}

export interface WorktreeCreateNeedsRepair<Issue> {
  readonly branchName: string;
  readonly repairIssues: readonly Issue[];
  readonly existingBranch?: string;
}

export const WORKTREE_CREATE_NEEDS_REPAIR: unique symbol = Symbol(
  'worktree-create-needs-repair',
);

export interface SingleRepoWorktreeCreatePorts<
  T extends WorktreeCreateTypes,
  Response,
> {
  decisions: Pick<
    WorktreeCreateDecisions<T>,
    'applyReservedWorktreeRecord' | 'applyWorktreeSetupRecord'
  >;
  git: WorktreeCreateGitPort;
  branchFacts: Pick<
    WorktreeCreateBranchFacts,
    'suggestedExists' | 'assertCreatable' | 'reresolveExactBase'
  >;
  dirs: Pick<WorktreeCreateCheckoutDirs, 'prepareParent'>;
  lifecycle: WorktreeCreateLifecyclePort<T, Response>;
}

export interface MultiRepoWorktreeCreateHostPorts<
  T extends WorktreeCreateTypes,
  Issue,
> {
  decisions: Pick<
    WorktreeCreateDecisions<T>,
    'applyReservedWorktreeRecord' | 'applyWorktreeSetupRecord'
  >;
  git: WorktreeCreateGitPort;
  branchFacts: Omit<WorktreeCreateBranchFacts, 'reresolveExactBase'>;
  dirs: WorktreeCreateCheckoutDirs;
  rootFiles: WorktreeCreateRootFiles<Issue>;
}

export interface MultiRepoWorktreeCreatePorts<
  T extends WorktreeCreateTypes,
  Response,
  Issue,
> extends MultiRepoWorktreeCreateHostPorts<T, Issue> {
  lifecycle: WorktreeCreateLifecyclePort<T, Response, Issue> & {
    rootFailureHealthIssue(error: Error): T['healthIssue'];
  };
}

export interface MultiRepoCreateScope {
  readonly owner: string | null;
  readonly allRepositories: boolean;
  readonly checkouts: ReadonlyMap<
    string,
    { readonly dirName: string; readonly repoPath: string }
  >;
}

export interface MultiRepoCreateScopeRead {
  readonly owner: string | null;
  readonly repos: readonly MemberCheckoutRepo[];
}

export interface MultiRepoCreateScopeCheck {
  readonly admitted: MultiRepoCreateScope;
  read(): Promise<MultiRepoCreateScopeRead>;
}

export function multiRepoCreateScope(
  owner: string | null,
  repos: readonly MemberCheckoutRepo[],
  selectedIds?: Iterable<string>,
): MultiRepoCreateScope {
  const selected = new Set(selectedIds ?? repos.map((repo) => repo.id));
  const checkouts = new Map<string, { dirName: string; repoPath: string }>();
  for (const group of includedMemberCheckouts(repos, selected))
    for (const id of group.memberIds)
      if (selected.has(id))
        checkouts.set(id, { dirName: group.dirName, repoPath: group.repoPath });
  return { owner, allRepositories: selectedIds === undefined, checkouts };
}

export function multiRepoCreateScopeDrift(
  admitted: MultiRepoCreateScope,
  current: MultiRepoCreateScope,
): 'ownership' | 'selection' | null {
  if (admitted.owner !== current.owner) return 'ownership';
  for (const [id, checkout] of admitted.checkouts) {
    const now = current.checkouts.get(id);
    if (
      !now ||
      now.dirName !== checkout.dirName ||
      !sameRepositoryPath(now.repoPath, checkout.repoPath)
    )
      return 'selection';
  }
  return null;
}

async function readScopeDrift(
  check: MultiRepoCreateScopeCheck,
): Promise<'ownership' | 'selection' | null> {
  const { owner, repos } = await check.read();
  const { admitted } = check;
  const drift = multiRepoCreateScopeDrift(
    admitted,
    multiRepoCreateScope(owner, repos, admitted.checkouts.keys()),
  );
  if (drift) return drift;
  return admitted.allRepositories &&
    repos.some((repo) => !admitted.checkouts.has(repo.id))
    ? 'selection'
    : null;
}

const SCOPE_CHANGED: Readonly<Record<'ownership' | 'selection', string>> = {
  ownership:
    "This project's owner changed while the worktree was being created.",
  selection:
    "This project's repositories changed while the worktree was being created.",
};

async function assertScopeBeforeReservation(
  check: MultiRepoCreateScopeCheck,
): Promise<void> {
  let drift: 'ownership' | 'selection' | null;
  try {
    drift = await readScopeDrift(check);
  } catch (error) {
    throw new WorktreeCreationRefusedError(
      'configuration-unavailable',
      "Couldn't create this worktree because this project's settings couldn't be read.",
      { cause: error },
    );
  }
  if (drift)
    refuseWorktreeCreation(
      'configuration-unavailable',
      `${SCOPE_CHANGED[drift]} Try again.`,
    );
}

export interface ExistingBranchFact {
  readonly local: boolean;
  readonly remote: boolean;
  readonly originRefreshed: boolean;
  readonly checkedOutAt?: string;
}

export type BranchFactsAfterFetch = Pick<
  ExistingBranchFact,
  'local' | 'remote' | 'originRefreshed'
>;

export function originUncheckedRefusal(
  branch: string,
  repository: string,
): string {
  return `Couldn't check origin for branch "${branch}" in "${repository}". Try again when origin is reachable.`;
}

export class WorktreeOriginUncheckedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeOriginUncheckedError';
    classifyError(this, 'external.worktree_origin_unchecked');
  }
}

export function reusesExistingBranch(
  fact: BranchFactsAfterFetch,
  branch: string,
  repository: string,
): boolean {
  if (fact.local || fact.remote) return true;
  if (!fact.originRefreshed)
    throw new WorktreeOriginUncheckedError(
      originUncheckedRefusal(branch, repository),
    );
  return false;
}

export function assertOriginChecked<K>(
  facts: ReadonlyMap<K, ExistingBranchFact>,
  branch: string,
  nameOf: (key: K) => string,
): void {
  for (const [key, fact] of facts)
    if (!(fact.local || fact.remote) && !fact.originRefreshed)
      refuseWorktreeCreation(
        'origin-unchecked',
        originUncheckedRefusal(branch, nameOf(key)),
      );
}

export function assertExistingBranchUsable<K>(
  facts: ReadonlyMap<K, ExistingBranchFact>,
  branch: string,
  nameOf: (key: K) => string,
): ReadonlyMap<K, boolean> {
  const all = [...facts.values()];
  if (!all.some((fact) => fact.local || fact.remote))
    refuseWorktreeCreation(
      'branch-not-found',
      all.every((fact) => fact.originRefreshed)
        ? `Branch "${branch}" was not found`
        : `Branch "${branch}" was not found, and origin could not be refreshed`,
    );
  if (all.some((fact) => fact.checkedOutAt !== undefined))
    refuseWorktreeCreation(
      'branch-checked-out',
      `Branch "${branch}" is already checked out in another worktree`,
    );
  assertOriginChecked(facts, branch, nameOf);
  return new Map(
    [...facts].map(([key, fact]) => [key, fact.local || fact.remote]),
  );
}

const MAX_RESERVATION_ATTEMPTS = 8;

function normalizeError(error: unknown): Error {
  return error instanceof Error || isNativeError(error)
    ? error
    : new Error(String(error));
}

export interface WorktreeReservationPlan {
  workspaceId: string;
  existingWorktreeIds?: readonly string[];
  restoreWorktreeId?: string;
  claimedWorktreeId?: string;
  claimedWorktreeName?: string;
  sidebarItemGroupId?: string;
  expectedRevision?: number;
  keyed?: W5KeyedAttempt;
  boundaryAttempt?: W5KeyedAttempt;
  scope?: MultiRepoCreateScopeCheck;
}

export interface WorktreeReservation<
  T extends WorktreeCreateTypes,
  C extends WorktreeClaim,
> {
  claim: C;
  worktree: T['worktree'];
}

export async function reserveWorktreeCreation<
  T extends WorktreeCreateTypes,
  C extends WorktreeClaim,
>(
  ports: WorktreeCreateReservationPorts<T, C>,
  plan: WorktreeReservationPlan,
): Promise<WorktreeReservation<T, C>> {
  if (plan.scope) await assertScopeBeforeReservation(plan.scope);
  const taken = await ports.claim.readTaken();
  const candidateNames = new Set(taken.listedNames);
  for (const id of plan.existingWorktreeIds ?? []) {
    if (!isWorktreeUuid(id)) candidateNames.add(id);
  }
  for (const name of taken.reservedNames) candidateNames.add(name);
  const restoring = isWorktreeUuid(plan.restoreWorktreeId);
  const claimedUuid =
    !restoring &&
    isWorktreeUuid(plan.claimedWorktreeId) &&
    !taken.listedWorktreeIds.has(plan.claimedWorktreeId)
      ? plan.claimedWorktreeId
      : undefined;
  const nameClaim =
    plan.claimedWorktreeName ??
    (isWorktreeUuid(plan.claimedWorktreeId)
      ? undefined
      : plan.claimedWorktreeId);
  const claimedName =
    nameClaim !== undefined &&
    !restoring &&
    ports.claim.isClaimableName(nameClaim) &&
    !candidateNames.has(nameClaim)
      ? nameClaim
      : undefined;

  const { keyed, boundaryAttempt } = plan;
  let candidatesCleaned = true;
  const reservationAttempt = keyed ?? boundaryAttempt;
  for (let attempt = 0; attempt < MAX_RESERVATION_ATTEMPTS; attempt += 1) {
    boundaryAttempt?.beforeEffects();
    let claim: C;
    let acquired = false;
    const onAcquired = (): void => {
      acquired = true;
      keyed?.beforeEffects();
    };
    try {
      claim = await ports.claim.claim(
        {
          candidateNames,
          ...(restoring
            ? { restoreWorktreeId: plan.restoreWorktreeId }
            : {
                preferredWorktreeId: claimedUuid,
                claimedName: attempt === 0 ? claimedName : undefined,
              }),
          captureIdentity: reservationAttempt !== undefined,
        },
        onAcquired,
      );
    } catch (error) {
      if (keyed && !acquired && candidatesCleaned)
        throw keyed.confirmEffectsAbsent(normalizeError(error));
      throw error;
    }
    const removeEmptyClaim = (): Promise<void> =>
      reservationAttempt
        ? ports.claim.removeEmpty(claim)
        : ports.claim.remove(claim);
    const discardCandidate = async (): Promise<void> => {
      try {
        await removeEmptyClaim();
      } catch (error) {
        if (!keyed) throw error;
        candidatesCleaned = false;
      }
    };
    let committing = false;
    const publicationStarted = (): boolean =>
      committing && ports.step.writeStarted();
    try {
      if (ports.row.isCandidateUsable) {
        let usable = false;
        try {
          usable = await ports.row.isCandidateUsable(claim.displayName);
        } catch (error) {
          if (!keyed) await removeEmptyClaim();
          throw error;
        }
        if (!usable) {
          await discardCandidate();
          candidateNames.add(claim.displayName);
          continue;
        }
      }

      let built: T['worktree'] | 'occupied';
      try {
        built = await ports.row.build(claim);
      } catch (error) {
        if (!keyed) await removeEmptyClaim();
        throw error;
      }
      if (built === 'occupied') {
        await discardCandidate();
        candidateNames.add(claim.displayName);
        continue;
      }
      const worktree = built;
      let collision = false;
      try {
        committing = true;
        const reserved = await ports.step.commit(() =>
          ports.decisions.applyWorktreeCreationReservation(
            plan.workspaceId,
            {
              kind: 'worktree.create.reserve',
              worktree,
              sidebarItemGroupId: plan.sidebarItemGroupId,
            },
            { expectedRevision: plan.expectedRevision },
          ),
        );
        collision = reserved.status === 'collision';
      } catch (error) {
        if (
          keyed ||
          (boundaryAttempt &&
            !publicationStarted() &&
            ports.step.isLocalSandboxRefusal(error))
        )
          throw error;
        await ports.claim.removeIfUnregistered(claim);
        throw error;
      }

      if (!collision) return { claim, worktree };

      await discardCandidate();
      candidateNames.add(claim.displayName);
    } catch (error) {
      if (
        !publicationStarted() &&
        reservationAttempt &&
        (keyed || ports.step.isLocalSandboxRefusal(error))
      ) {
        let removed = false;
        try {
          await removeEmptyClaim();
          removed = true;
        } catch {}
        if (removed && candidatesCleaned)
          throw reservationAttempt.confirmEffectsAbsent(normalizeError(error));
      }
      throw error;
    }
  }

  const exhausted = new Error(
    `Failed to reserve a unique worktree id after ${MAX_RESERVATION_ATTEMPTS} attempts`,
  );
  throw candidatesCleaned && keyed
    ? keyed.confirmEffectsAbsent(exhausted)
    : exhausted;
}

export interface SingleRepoWorktreeCreatePlan {
  target: WorktreeCreateTarget;
  createdAt: string;
  reservedBranchName: string;
  existingBranch: string | null;
  suggestedBranch: string | null;
  requestedBranch: string | null;
  existingBranchNamespace?: 'local' | 'origin';
  base: WorktreeCreateBase | null;
  reresolveExactBase: boolean;
  defaultStartPoint?: string;
  deferred: boolean;
}

function recordCreatePhase<T extends WorktreeCreateTypes>(
  decisions: Pick<WorktreeCreateDecisions<T>, 'applyReservedWorktreeRecord'>,
  ref: ReservedWorktreeTarget,
  phase: WorktreeCreationPhase | undefined,
  recoveryRequired = false,
  healthIssue?: T['healthIssue'],
): Promise<boolean> {
  return decisions.applyReservedWorktreeRecord(ref, {
    kind: 'worktree.create.phase',
    phase,
    recoveryRequired,
    healthIssue,
  });
}

interface WorktreeCreateSetupFrame<
  T extends WorktreeCreateTypes,
  Response,
  Issue,
> {
  readonly decisions: Pick<
    WorktreeCreateDecisions<T>,
    'applyReservedWorktreeRecord' | 'applyWorktreeSetupRecord'
  >;
  readonly lifecycle: WorktreeCreateLifecyclePort<T, Response, Issue>;
  readonly ref: ReservedWorktreeTarget;
  readonly deferred: boolean;
  readonly cancel: () => Promise<null>;
}

async function runWorktreeCreateSetup<
  T extends WorktreeCreateTypes,
  Response,
  Issue,
>(
  frame: WorktreeCreateSetupFrame<T, Response, Issue>,
  checkout: () => Promise<WorktreeCreationPromoteDecision | null>,
): Promise<string | null> {
  const { decisions, lifecycle, ref, cancel } = frame;
  let releaseCodeGraphRefresh: (() => void) | undefined;
  let endReadyProjection: (() => void) | undefined;
  let postCreateSetupStarted = false;
  try {
    const promotion = await checkout();
    if (promotion === null) return null;
    const { branchName } = promotion;

    await lifecycle.afterCheckout();
    if (!(await lifecycle.shouldContinue())) return await cancel();
    releaseCodeGraphRefresh = lifecycle.deferCodeGraphRefresh();

    await lifecycle.beforeGitReady(branchName);
    if (!(await lifecycle.shouldContinue())) return await cancel();

    endReadyProjection = lifecycle.beginReadyProjection();
    const promoted = frame.deferred
      ? await decisions.applyReservedWorktreeRecord(ref, promotion)
      : await decisions
          .applyWorktreeSetupRecord(ref, promotion)
          .then(() => true);
    if (!promoted || !(await lifecycle.shouldContinue())) return await cancel();

    const ready = await lifecycle.ready({
      branchName,
      releaseCodeGraphRefresh: releaseCodeGraphRefresh ?? ((): void => {}),
      endReadyProjection: endReadyProjection ?? ((): void => {}),
    });
    if (ready === 'cancelled') return await cancel();
    postCreateSetupStarted = ready.started;
    return branchName;
  } catch (thrown) {
    let error = thrown;
    const initialStorageFailure = lifecycle.storageFailure(error);
    if (!lifecycle.isStorageUnavailable(error)) {
      try {
        if (!(await lifecycle.shouldContinue())) return await cancel();
      } catch (cleanupError) {
        error = cleanupError;
      }
    }

    const normalizedError = normalizeError(error);
    const healthIssue = lifecycle.failureHealthIssue(normalizedError);
    let storageUnavailable = lifecycle.isStorageUnavailable(error);
    let storageFailure = initialStorageFailure;
    const marked = await recordCreatePhase(
      decisions,
      ref,
      undefined,
      true,
      healthIssue,
    ).catch((phaseError: unknown) => {
      storageUnavailable ||= lifecycle.isStorageUnavailable(phaseError);
      if (storageFailure !== undefined) {
        const secondary = lifecycle.storageFailure(phaseError);
        if (secondary === undefined || secondary === 'unreadable')
          storageFailure = 'unreadable';
        else if (storageFailure === 'overloaded') storageFailure = secondary;
      }
      return undefined;
    });
    if (marked === false && frame.deferred) return null;
    lifecycle.failed({
      error: normalizedError,
      healthIssue,
      storageUnavailable,
      ...(storageFailure === undefined ? {} : { storageFailure }),
    });
    throw normalizedError;
  } finally {
    if (!postCreateSetupStarted) {
      releaseCodeGraphRefresh?.();
      endReadyProjection?.();
    }
  }
}

export async function runSingleRepoCreation<
  T extends WorktreeCreateTypes,
  Response,
>(
  ports: SingleRepoWorktreeCreatePorts<T, Response>,
  plan: SingleRepoWorktreeCreatePlan,
): Promise<Response> {
  const { decisions, lifecycle } = ports;
  const ref: ReservedWorktreeTarget = {
    workspaceId: plan.target.workspaceId,
    worktreeId: plan.target.worktreeId,
    createdAt: plan.createdAt,
  };
  let base = plan.base;

  try {
    await ports.dirs.prepareParent(plan.target);
  } catch (error) {
    await recordCreatePhase(decisions, ref, 'reserved', true);
    throw normalizeError(error);
  }

  const runPhaseB = (): Promise<string | null> => {
    let createdBranchName: string | null = null;
    const cancel = async (): Promise<null> => {
      await lifecycle.cancelled(createdBranchName);
      return null;
    };
    return runWorktreeCreateSetup(
      { decisions, lifecycle, ref, deferred: plan.deferred, cancel },
      async () => {
        if (!(await lifecycle.shouldContinue())) return await cancel();

        await recordCreatePhase(decisions, ref, 'git-setup');
        let shouldUseExistingBranch = plan.existingBranch !== null;
        if (plan.suggestedBranch) {
          shouldUseExistingBranch = await ports.branchFacts.suggestedExists(
            plan.target,
            plan.suggestedBranch,
          );
          if (!shouldUseExistingBranch) {
            await ports.branchFacts.assertCreatable(
              [plan.target],
              plan.suggestedBranch,
            );
          }
        }
        const branchToReuse = plan.existingBranch ?? plan.suggestedBranch;

        if (plan.reresolveExactBase)
          base = await ports.branchFacts.reresolveExactBase(plan.target);

        createdBranchName =
          shouldUseExistingBranch && branchToReuse
            ? await ports.git.add(plan.target, branchToReuse, {
                kind: 'existingBranch',
                namespace: plan.existingBranchNamespace,
              })
            : base
              ? await ports.git.add(plan.target, plan.reservedBranchName, {
                  kind: 'startPoint',
                  startPoint: base.startPoint,
                  trackingRef: base.trackingRef,
                })
              : plan.defaultStartPoint
                ? await ports.git.add(plan.target, plan.reservedBranchName, {
                    kind: 'startPoint',
                    startPoint: plan.defaultStartPoint,
                  })
                : await ports.git.add(plan.target, plan.reservedBranchName);

        if (!(await lifecycle.shouldContinue())) return await cancel();

        if (
          plan.requestedBranch &&
          createdBranchName !== plan.requestedBranch
        ) {
          throw new WorktreeCreationRefusedError(
            'branch-reserved',
            `Branch name "${plan.requestedBranch}" is already in use or invalid`,
          );
        }
        return {
          kind: 'worktree.create.promote',
          workspaceKind: 'single-repo',
          branchName: createdBranchName,
          trackedBaseBranch: base?.trackedBranch,
        };
      },
    );
  };

  if (plan.deferred) {
    const pending = await lifecycle.respond({
      branchName: plan.reservedBranchName,
      setupPhase: 'git-pending',
      trackedBaseBranch: base?.trackedBranch,
    });
    lifecycle.schedule(runPhaseB);
    return pending;
  }

  const branchName = await runPhaseB();
  if (branchName === null) throw new Error('Worktree setup was cancelled');
  return lifecycle.respond({
    branchName,
    trackedBaseBranch: base?.trackedBranch,
  });
}

export interface MultiRepoCheckout {
  readonly target: WorktreeCreateTarget;
  readonly repoPathText: string;
  readonly base?: {
    readonly startPoint: string;
    readonly trackingRef?: string;
  };
  readonly defaultStartPoint?: string;
  readonly restoredBranchExpected?: boolean;
  readonly existingBranchFound?: boolean;
}

export interface MultiRepoMemberCheckout extends MultiRepoCheckout {
  readonly name: string;
  readonly memberIds: readonly string[];
}

interface MultiRepoCheckoutPlanBase {
  readonly ref: ReservedWorktreeTarget;
  readonly existingBranch: string | null;
  readonly suggestedBranch: string | null;
  readonly baseWorktreeName: string | null;
  readonly members: readonly MultiRepoMemberCheckout[];
}

export interface MultiRepoRootPlan extends MultiRepoCheckoutPlanBase {
  readonly reservedBranchName: string;
  readonly requestedBranch: string | null;
  readonly explicitBranch: string | null;
  readonly projectName: string;
  readonly root: {
    readonly target: WorktreeCreateTarget;
    readonly source?: Omit<MultiRepoCheckout, 'target'>;
  };
  readonly trackedBase: boolean;
  readonly repairRoot: boolean;
  readonly restoreClaudeMd: boolean;
}

export type MultiRepoRootSetup<Issue> = {
  readonly branchName: string;
  readonly rootBranchName: string | null;
  readonly reusedSuggestedBranch: boolean;
} & (
  | { readonly status: 'ready' }
  | { readonly status: 'needs-repair'; readonly repairIssues: Issue[] }
);

export interface MultiRepoMemberCheckoutPlan extends MultiRepoCheckoutPlanBase {
  readonly branchName: string;
  readonly createdRepoBranches: Map<string, string>;
  sourceFailure(reason: unknown): object | undefined;
  snapshotRefusalCode(reason: unknown): string | undefined;
  shouldContinue(): Promise<boolean>;
}

type MultiRepoCheckoutPorts<T extends WorktreeCreateTypes, Issue> = Pick<
  MultiRepoWorktreeCreateHostPorts<T, Issue>,
  'decisions' | 'git' | 'branchFacts' | 'dirs' | 'rootFiles'
>;

async function setUpMultiRepoRoot<
  T extends WorktreeCreateTypes,
  Issue extends { readonly blocking: boolean; readonly message: string },
>(
  ports: MultiRepoCheckoutPorts<T, Issue>,
  plan: MultiRepoRootPlan,
): Promise<MultiRepoRootSetup<Issue>> {
  const { decisions, branchFacts } = ports;
  const { ref, existingBranch, suggestedBranch } = plan;
  const rootTarget = plan.root.target;
  const source = plan.root.source;
  const sharedName = (name: string): Promise<string | null> =>
    plan.explicitBranch
      ? Promise.resolve(plan.explicitBranch)
      : branchFacts.sharedAvailableName(
          [
            ...(source ? [rootTarget] : []),
            ...plan.members.map((member) => member.target),
          ],
          name,
        );
  const recordBranch = async (branchName: string): Promise<void> => {
    if (branchName === plan.reservedBranchName) return;
    await decisions.applyReservedWorktreeRecord(ref, {
      kind: 'worktree.create.branch',
      branchName,
    });
  };

  await recordCreatePhase(decisions, ref, 'git-setup');
  await ports.dirs.prepareParent(rootTarget);
  let branchName = plan.reservedBranchName;
  let reusedSuggestedBranch = false;
  if (!source) {
    if (plan.trackedBase && !existingBranch) {
      const shared = await sharedName(branchName);
      if (!shared) {
        throw new Error(
          `Unable to create a shared branch name for project "${plan.projectName}"`,
        );
      }
      branchName = shared;
    }
    await ports.dirs.createEmptyRoot(rootTarget);
    await recordBranch(branchName);
    return {
      status: 'ready',
      branchName,
      rootBranchName: null,
      reusedSuggestedBranch,
    };
  }

  if (suggestedBranch) {
    reusedSuggestedBranch = await branchFacts.suggestedExists(
      rootTarget,
      suggestedBranch,
    );
    if (!reusedSuggestedBranch) {
      await branchFacts.assertCreatable([rootTarget], suggestedBranch);
    }
  }
  let branchToReuse =
    existingBranch ?? (reusedSuggestedBranch ? suggestedBranch : null);
  if (existingBranch && source.restoredBranchExpected === false) {
    const presence = await branchFacts.existsAfterFetch(
      rootTarget,
      existingBranch,
    );
    if (presence.local || presence.remote) {
      throw new Error(
        `Cannot safely restore branch "${existingBranch}" because it appeared in repository "${source.repoPathText}" after restore validation.`,
      );
    }
    branchToReuse = null;
  }
  if (branchToReuse) {
    branchName = await ports.git.add(rootTarget, branchToReuse, {
      kind: 'existingBranch',
    });
  } else {
    const startPoint = source.base?.startPoint;
    if (plan.baseWorktreeName !== null && !startPoint) {
      throw new Error(
        `Base worktree "${plan.baseWorktreeName}" is missing the project root repository`,
      );
    }
    if (startPoint) {
      const shared = await sharedName(branchName);
      if (!shared) {
        throw new Error(
          `Unable to create a shared branch name for project "${plan.projectName}"`,
        );
      }
      branchName = await ports.git.add(rootTarget, shared, {
        kind: 'startPoint',
        startPoint,
        trackingRef: source.base?.trackingRef,
      });
    } else {
      branchName = source.defaultStartPoint
        ? await ports.git.add(rootTarget, branchName, {
            kind: 'startPoint',
            startPoint: source.defaultStartPoint,
          })
        : await ports.git.add(rootTarget, branchName);
    }
  }

  if (plan.requestedBranch && branchName !== plan.requestedBranch) {
    throw new Error(
      `Branch name "${plan.requestedBranch}" is already in use or invalid`,
    );
  }
  await recordBranch(branchName);

  const repairIssues = await ports.rootFiles.validate(rootTarget);
  if (repairIssues.some((issue) => issue.blocking)) {
    if (!plan.repairRoot) {
      return {
        status: 'needs-repair',
        branchName,
        rootBranchName: branchName,
        reusedSuggestedBranch,
        repairIssues,
      };
    }
    await recordCreatePhase(decisions, ref, 'source-root-repair');
    const blockingIssues = (
      await ports.rootFiles.repair(rootTarget, plan.restoreClaudeMd)
    ).filter((issue) => issue.blocking);
    if (blockingIssues.length > 0) {
      throw new Error(blockingIssues.map((issue) => issue.message).join('; '));
    }
  }
  return {
    status: 'ready',
    branchName,
    rootBranchName: branchName,
    reusedSuggestedBranch,
  };
}

async function addMultiRepoMemberCheckouts<
  T extends WorktreeCreateTypes,
  Issue,
>(
  ports: Omit<MultiRepoCheckoutPorts<T, Issue>, 'rootFiles'>,
  plan: MultiRepoMemberCheckoutPlan,
): Promise<'added' | 'cancelled'> {
  const { branchFacts } = ports;
  const { existingBranch, suggestedBranch, branchName } = plan;
  await recordCreatePhase(ports.decisions, plan.ref, 'git-setup');
  const results = await Promise.allSettled(
    plan.members.map(async (member) => {
      const { target } = member;
      await ports.dirs.prepareParent(target);
      let branchToReuse =
        suggestedBranch &&
        (await branchFacts.suggestedExists(target, suggestedBranch))
          ? suggestedBranch
          : null;
      if (existingBranch) {
        const { local, remote } = await branchFacts.existsAfterFetch(
          target,
          existingBranch,
        );
        if (
          member.restoredBranchExpected !== undefined &&
          member.restoredBranchExpected !== (local || remote)
        ) {
          throw new Error(
            `Cannot safely restore branch "${existingBranch}" because its availability changed in repository "${member.repoPathText}" after restore validation.`,
          );
        }
        if (member.existingBranchFound === true && !(local || remote)) {
          throw new Error(
            `Branch "${existingBranch}" was in repository "${member.repoPathText}" when the worktree was requested, and is gone now.`,
          );
        }
        branchToReuse = local || remote ? existingBranch : null;
      }
      const record = (created: string): void => {
        for (const id of member.memberIds)
          plan.createdRepoBranches.set(id, created);
      };
      if (branchToReuse) {
        record(
          await ports.git.add(target, branchToReuse, {
            kind: 'existingBranch',
          }),
        );
        return;
      }
      const startPoint = member.base?.startPoint;
      if (plan.baseWorktreeName !== null && !startPoint) {
        throw new Error(
          `Base worktree "${plan.baseWorktreeName}" is missing repo "${member.name}"`,
        );
      }
      const created = startPoint
        ? await ports.git.add(target, branchName, {
            kind: 'startPoint',
            startPoint,
            trackingRef: member.base?.trackingRef,
          })
        : member.defaultStartPoint
          ? await ports.git.add(target, branchName, {
              kind: 'startPoint',
              startPoint: member.defaultStartPoint,
            })
          : await ports.git.add(target, branchName);
      record(created);
      if (created !== branchName) {
        throw new Error(
          `Repo "${member.name}" created branch "${created}" instead of "${branchName}"`,
        );
      }
    }),
  );

  if (!(await plan.shouldContinue())) return 'cancelled';
  const failed = results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failed.length === 0) return 'added';
  if (failed.length === 1) throw failed[0].reason;
  const reasons = failed
    .map(
      (failure, index) =>
        `  ${index + 1}. ${
          failure.reason instanceof Error
            ? failure.reason.message
            : String(failure.reason)
        }`,
    )
    .join('\n');
  const combined = new Error(
    `${failed.length} repos failed worktree creation:\n${reasons}`,
  );
  const classifications = failed.map((failure) =>
    plan.sourceFailure(failure.reason),
  );
  if (classifications.every((failure) => failure !== undefined)) {
    Object.assign(combined, classifications[0]);
  }
  const codes = failed.map((failure) =>
    plan.snapshotRefusalCode(failure.reason),
  );
  if (codes.every((code) => code !== undefined)) {
    Object.assign(combined, { code: codes[0] });
  }
  throw combined;
}

export interface MultiRepoCreatePlan
  extends
    MultiRepoRootPlan,
    Pick<MultiRepoMemberCheckoutPlan, 'sourceFailure' | 'snapshotRefusalCode'> {
  readonly trackedRepoBaseBranches?: Readonly<Record<string, string>>;
  readonly deferred: boolean;
  readonly scope?: MultiRepoCreateScopeCheck;
}

export async function runMultiRepoCreation<
  T extends WorktreeCreateTypes,
  Response,
  Issue extends { readonly blocking: boolean; readonly message: string },
>(
  ports: MultiRepoWorktreeCreatePorts<T, Response, Issue>,
  plan: MultiRepoCreatePlan,
): Promise<Response> {
  const { decisions, lifecycle } = ports;
  const { ref, trackedRepoBaseBranches } = plan;
  let branchName = plan.reservedBranchName;
  let rootBranchName: string | null = null;
  const repairEvent = (
    root: MultiRepoRootSetup<Issue> & { status: 'needs-repair' },
  ): WorktreeCreateNeedsRepair<Issue> => {
    const existingBranch =
      plan.existingBranch ??
      (root.reusedSuggestedBranch ? plan.suggestedBranch : null);
    return {
      branchName: root.branchName,
      repairIssues: root.repairIssues,
      ...(existingBranch ? { existingBranch } : {}),
    };
  };

  const runPhaseB = async (
    includeRootSetup: boolean,
  ): Promise<string | null | typeof WORKTREE_CREATE_NEEDS_REPAIR> => {
    const createdRepoBranches = new Map<string, string>();
    let needsRepair = false;
    const cancel = async (): Promise<null> => {
      await lifecycle.cancelled(rootBranchName, createdRepoBranches);
      return null;
    };
    const branch = await runWorktreeCreateSetup(
      { decisions, lifecycle, ref, deferred: plan.deferred, cancel },
      async () => {
        if (!(await lifecycle.shouldContinue())) return await cancel();
        if (includeRootSetup) {
          const root = await setUpMultiRepoRoot(ports, plan);
          if (!(await lifecycle.shouldContinue())) {
            rootBranchName = root.rootBranchName;
            return await cancel();
          }
          if (root.status === 'needs-repair') {
            await recordCreatePhase(decisions, ref, 'source-root-repair', true);
            needsRepair = lifecycle.needsRepair?.(repairEvent(root)) === true;
            return null;
          }
          branchName = root.branchName;
          rootBranchName = root.rootBranchName;
        }
        const members = await addMultiRepoMemberCheckouts(ports, {
          ...plan,
          branchName,
          createdRepoBranches,
          shouldContinue: () => lifecycle.shouldContinue(),
        });
        if (members === 'cancelled') return await cancel();
        const drift = plan.scope
          ? await readScopeDrift(plan.scope).catch((): never => {
              throw new Error(
                "This project's settings couldn't be read while the worktree was being created.",
              );
            })
          : null;
        if (drift) throw new Error(SCOPE_CHANGED[drift]);
        return {
          kind: 'worktree.create.promote',
          workspaceKind: 'multi-repo',
          branchName,
          trackedRepoBaseBranches,
        };
      },
    );
    return needsRepair ? WORKTREE_CREATE_NEEDS_REPAIR : branch;
  };

  if (plan.deferred) {
    const pending = await lifecycle.respond({
      branchName,
      setupPhase: 'git-pending',
      trackedRepoBaseBranches,
    });
    lifecycle.schedule(() => runPhaseB(true));
    return pending;
  }

  let root: MultiRepoRootSetup<Issue>;
  try {
    root = await setUpMultiRepoRoot(ports, plan);
  } catch (error) {
    const normalizedError = normalizeError(error);
    await recordCreatePhase(
      decisions,
      ref,
      undefined,
      true,
      lifecycle.rootFailureHealthIssue(normalizedError),
    );
    throw normalizedError;
  }
  if (root.status === 'needs-repair') {
    return lifecycle.respond({
      branchName: root.branchName,
      trackedRepoBaseBranches,
      needsRepair: repairEvent(root),
    });
  }
  branchName = root.branchName;
  rootBranchName = root.rootBranchName;
  const created = await runPhaseB(false);
  if (typeof created !== 'string') {
    throw new Error('Worktree setup was cancelled');
  }
  return lifecycle.respond({ branchName: created, trackedRepoBaseBranches });
}
