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

/*
 * Worktree create orchestration (CAN-4097 L5-2) for `core.worktree.create`
 * and the desktop create channels: the refusals, the keyed request and its
 * pre-effect refusal predicate, the claim and reservation loop, and a
 * single-repository create's Git setup (phase B). Core decides the order,
 * the add mode, the cancellation points and the failure records; it applies
 * P0's W6b decisions through `W5LifecycleDecisionPort` and reaches Git
 * through the `worker.git.worktree.add` port. The host keeps admission, every
 * read, the metadata claim, every path and the lifecycle hooks, and binds the
 * ports per create (desktop: `main/lib/worktree-create-ports.ts`). The
 * keyed runner stays in the host adapter, as for workspace create.
 *
 * The multi-repository members below (root files, the empty root, shared
 * branch names, needs-repair) are bound by the host since L5-2c-a. Since
 * L5-2c-b2 a multi-repository create's setup runs here too
 * (`runMultiRepoCreation`), on the same setup frame as the single-repository
 * one.
 */

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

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
  /** The project's settings read was not authoritative (CAN-7900). */
  | 'configuration-unavailable'
  /** CAN-10092: the creating Bot already runs as many tasks as it may. */
  | 'bot-work-limit'
  /** CAN-10101: the creating Bot's running tasks could not be read in time. */
  | 'bot-work-limit-unreadable';

/**
 * The refusals a person can act on, by what they do next (CAN-9854). A closed
 * list: an unlisted reason (a request only our own UI builds, a read-only or
 * unreadable project, a held checkout path) stays an unexpected failure.
 */
const PRESENTED_REFUSALS: Readonly<
  Partial<Record<WorktreeCreationRefusal, AppErrorCode>>
> = {
  'invalid-branch-name': 'input.worktree_branch_name_invalid',
  'branch-reserved': 'external.worktree_branch_name_taken',
  'branch-checked-out': 'external.worktree_branch_in_use',
  'branch-not-found': 'external.worktree_branch_not_found',
  'base-not-found': 'external.worktree_branch_not_found',
  // CAN-10101: a Bot reads these through a relayed create in every build.
  'bot-work-limit': 'external.bot_work_limit',
  'bot-work-limit-unreadable': 'external.bot_work_limit_unreadable',
};

/**
 * Worktree creation was refused at admission or identity validation. The name
 * stays `Error`, so the legacy message is unchanged. A listed reason is
 * classified here, its one place, so an IPC rejection presents it with fixed
 * catalog copy that never repeats the branch or the checkout path.
 */
export class WorktreeCreationRefusedError extends Error {
  /** Internal checkout identity hint; adapters must never serialize this path. */
  readonly checkoutPath?: string;
  // `declare`: only some programs' libs (via type-fest) give Error a `cause`.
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

/**
 * The errors a keyed create releases its key for, when thrown before the
 * attempt's first effect: a refusal, or an invalid identifier.
 */
export function isWorktreeCreationPreEffectRefusal(error: unknown): boolean {
  return (
    error instanceof WorktreeCreationRefusedError ||
    error instanceof IdentifierValidationError
  );
}

// ---------------------------------------------------------------------------
// Keyed request
// ---------------------------------------------------------------------------

/** The admitted create request fields a keyed create fingerprints. */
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

/**
 * The parameters a keyed `core.worktree.create` fingerprints. The field set
 * and order are the receipts' own: changing either changes every saved
 * fingerprint.
 */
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
    // Undefined parameters are omitted from the fingerprint, so receipts
    // of callers that keep the timestamped default are unchanged.
    defaultBranchNaming: options.defaultBranchNaming,
    // A retry of one attempt resends its key and claim; a replay returns
    // the id the first call actually got, including a fallback id.
    claimedWorktreeId: options.claimedWorktreeId,
    claimedWorktreeName: options.claimedWorktreeName,
  };
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** A create's recorded setup phase. */
export type WorktreeCreationPhase =
  | 'reserved'
  | 'git-setup'
  | 'source-root-repair'
  | 'git-ready';

/**
 * The host types create orchestration carries. Core reads only a reserved
 * row's `branchName` and `createdAt`; everything else stays the host's.
 */
export interface WorktreeCreateTypes extends W5LifecycleTypes {
  readonly worktree: {
    readonly branchName: string;
    readonly createdAt: string;
  };
  readonly creationPhase: WorktreeCreationPhase;
}

/**
 * One checkout a create adds. No `repoId` is a single-repository worktree;
 * `WORKSPACE_ROOT_REPO_ID` is a multi-repository worktree's root; any other
 * is a checkout group's folder (its owner member's id). Use one object per
 * checkout: the host matches its projection by these fields.
 */
export interface WorktreeCreateTarget {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}

/** A claimed worktree identity: its id and its checkout folder's name. */
export interface WorktreeClaim {
  readonly worktreeId: string;
  readonly displayName: string;
}

/** Where a new branch starts and the base branch the worktree tracks. */
export interface WorktreeCreateBase {
  readonly trackedBranch: string;
  readonly startPoint: string;
  readonly trackingRef?: string;
}

/**
 * How an add creates its checkout: `worker.git.worktree.add` revision 2's
 * `WorkerGitWorktreeAddMode`, restated because this module imports no Git
 * policy. No mode is revision 1's new branch.
 */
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

/** The deferred setup's storage failure evidence (privacy-safe). */
export type WorktreeCreateStorageFailure =
  | 'overloaded'
  | 'authority-unreachable'
  | 'unreadable';

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

export type WorktreeCreateDecisions<T extends WorktreeCreateTypes> = Pick<
  W5LifecycleDecisionPort<T>,
  | 'applyWorktreeCreationReservation'
  | 'applyReservedWorktreeRecord'
  | 'applyWorktreeSetupRecord'
  | 'applyReservedWorktreeRemoval'
>;

/** The names and ids a create must not claim, read once before claiming. */
export interface WorktreeCreateTakenNames {
  /** The listed rows' ids. */
  readonly listedWorktreeIds: ReadonlySet<string>;
  /** The listed rows' names. */
  readonly listedNames: readonly string[];
  /** Names reserved outside the list: pending claims, folders, branches. */
  readonly reservedNames: Iterable<string>;
}

export interface WorktreeClaimRequest {
  /** Shared across attempts; the host adds each name it finds taken. */
  readonly candidateNames: Set<string>;
  /** A claimed UUID to use when its storage is clean. */
  readonly preferredWorktreeId?: string;
  /** A claimed checkout folder name to use when free. */
  readonly claimedName?: string;
  /** An archive restore's offered UUID; it keeps its own naming. */
  readonly restoreWorktreeId?: string;
  /** Record the claim's identity, so its removal can prove it empty. */
  readonly captureIdentity: boolean;
}

/** The metadata claim: the exclusive `mkdir` naming a worktree's storage. */
export interface WorktreeCreateClaimPort<C extends WorktreeClaim> {
  readTaken(): Promise<WorktreeCreateTakenNames>;
  /** Whether a client's name claim has the generator's shape. */
  isClaimableName(name: string): boolean;
  /**
   * Claims a free identity. `onAcquired` runs as the claim's directory is
   * made, before anything else is written.
   */
  claim(request: WorktreeClaimRequest, onAcquired: () => void): Promise<C>;
  /** Removes the claim and anything under it. */
  remove(claim: C): Promise<void>;
  /** Removes the claim only when it is proved empty; throws otherwise. */
  removeEmpty(claim: C): Promise<void>;
  /** Removes the claim only when an authoritative read lists no row for it. */
  removeIfUnregistered(claim: C): Promise<void>;
}

/** The reserved row a claim becomes. */
export interface WorktreeCreateRowPort<
  T extends WorktreeCreateTypes,
  C extends WorktreeClaim,
> {
  /** The row; `occupied` when a checkout it would add already exists. */
  build(claim: C): Promise<T['worktree'] | 'occupied'>;
  /** Whether a generated name's default branch is free. */
  isCandidateUsable?(displayName: string): Promise<boolean>;
}

/** The create's reservation step: its boundary commit and write marker. */
export interface WorktreeCreateReservationStep {
  /** Runs one reservation attempt in the create's boundary step. */
  commit(
    reserve: () => Promise<WorktreeCreationReservationOutcome>,
  ): Promise<WorktreeCreationReservationOutcome>;
  /** Whether the running or last attempt's reservation write began. */
  writeStarted(): boolean;
  /** A local sandbox state refusal, which a boundary attempt may release. */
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

/** `worker.git.worktree.add` for one checkout; the host binds its priority. */
export interface WorktreeCreateGitPort {
  /** The branch Git checked out. */
  add(
    target: WorktreeCreateTarget,
    branch: string,
    mode?: WorktreeCreateAddMode,
  ): Promise<string>;
}

/** Branch reads that stay direct host Git reads (compatibility). */
export interface WorktreeCreateBranchFacts {
  /** Whether a suggested branch exists locally or on origin. */
  suggestedExists(
    target: WorktreeCreateTarget,
    branch: string,
  ): Promise<boolean>;
  /** Refuses a new branch any target's repository already has. */
  assertCreatable(
    targets: readonly WorktreeCreateTarget[],
    branch: string,
  ): Promise<void>;
  /**
   * Multi-repo (L5-2c): a branch's presence after a fetch of origin, and
   * whether that fetch refreshed origin (CAN-10906, which repair reads). A
   * repository with no origin has nothing to refresh, so it counts as
   * refreshed.
   */
  existsAfterFetch(
    target: WorktreeCreateTarget,
    branch: string,
  ): Promise<BranchFactsAfterFetch>;
  /** Multi-repo (L5-2c): a branch name free in every target, or null. */
  sharedAvailableName(
    targets: readonly WorktreeCreateTarget[],
    name: string,
  ): Promise<string | null>;
  /** The picker's exact base, resolved again just before the add. */
  reresolveExactBase(target: WorktreeCreateTarget): Promise<WorktreeCreateBase>;
}

/** Checkout directories core never builds paths for. */
export interface WorktreeCreateCheckoutDirs {
  /** Makes the checkout's parent directory. */
  prepareParent(target: WorktreeCreateTarget): Promise<void>;
  /** Multi-repo (L5-2c): a source-less worktree's empty root. */
  createEmptyRoot(target: WorktreeCreateTarget): Promise<void>;
}

/** Multi-repo (L5-2c): the workspace root's managed files. */
export interface WorktreeCreateRootFiles<Issue> {
  validate(target: WorktreeCreateTarget): Promise<Issue[]>;
  repair(
    target: WorktreeCreateTarget,
    restoreClaudeMd: boolean,
  ): Promise<Issue[]>;
}

/** What a failed setup reports. */
export interface WorktreeCreateFailure<T extends WorktreeCreateTypes> {
  readonly error: Error;
  readonly healthIssue: T['healthIssue'];
  readonly storageUnavailable: boolean;
  readonly storageFailure?: WorktreeCreateStorageFailure;
}

/**
 * The host's lifecycle hooks, in today's order. Each runs where the create
 * always ran it; core only decides when.
 */
export interface WorktreeCreateLifecyclePort<
  T extends WorktreeCreateTypes,
  Response,
  Issue = never,
> {
  /** Whether setup still owns the reservation. */
  shouldContinue(): Promise<boolean>;
  /**
   * Removes a cancelled setup's effects and consumes its cancellation.
   * Multi-repo (L5-2c): `createdBranchName` is the root's, and
   * `createdRepoBranches` each member's branch by member id.
   */
  cancelled(
    createdBranchName: string | null,
    createdRepoBranches?: ReadonlyMap<string, string>,
  ): Promise<void>;
  /** After the add: the eager code graph seed, when no post-create setup runs. */
  afterCheckout(): Promise<void>;
  /** Defers the first graph refresh to post-create setup; returns its release. */
  deferCodeGraphRefresh(): (() => void) | undefined;
  /** The caller's own initialization before readiness. */
  beforeGitReady(branchName: string): Promise<void>;
  /** Starts the setup projection before promotion; returns its end. */
  beginReadyProjection(): (() => void) | undefined;
  /**
   * After promotion: effective config, the ready events, usage and the
   * post-create setup, each behind the cancellation check it always had.
   * `started` is whether post-create setup took over `release` and `end`.
   */
  ready(event: {
    branchName: string;
    releaseCodeGraphRefresh: () => void;
    endReadyProjection: () => void;
  }): Promise<'cancelled' | { started: boolean }>;
  /** Reports a failed setup after its row records it. */
  failed(failure: WorktreeCreateFailure<T>): void;
  failureHealthIssue(error: Error): T['healthIssue'];
  /** The storage failure an error proves, if any. */
  storageFailure(error: unknown): WorktreeCreateStorageFailure | undefined;
  /** Whether an error is unavailable worktree storage. */
  isStorageUnavailable(error: unknown): boolean;
  /**
   * Runs deferred setup in the project's serial queue. Multi-repo (L5-2c):
   * `WORKTREE_CREATE_NEEDS_REPAIR` leaves the setup pending, unsettled.
   */
  schedule(
    setup: () => Promise<string | null | typeof WORKTREE_CREATE_NEEDS_REPAIR>,
  ): void;
  /**
   * The create's response; a pending one before deferred setup runs.
   * Multi-repo (L5-2c): each member's tracked base, and a synchronous
   * create's root repair.
   */
  respond(result: {
    branchName: string;
    setupPhase?: 'git-pending';
    trackedBaseBranch?: string;
    trackedRepoBaseBranches?: Readonly<Record<string, string>>;
    needsRepair?: WorktreeCreateNeedsRepair<Issue>;
  }): Promise<Response>;
  /**
   * Multi-repo (L5-2c): reports a deferred root that needs repair, after its
   * row records `source-root-repair`; false when no caller takes the event,
   * so the setup fails instead.
   */
  needsRepair?(event: WorktreeCreateNeedsRepair<Issue>): boolean;
}

/** Multi-repo (L5-2c): a reserved root checkout that needs repair. */
export interface WorktreeCreateNeedsRepair<Issue> {
  readonly branchName: string;
  readonly repairIssues: readonly Issue[];
  /** The existing or reused suggested branch a repair checks out again. */
  readonly existingBranch?: string;
}

/**
 * Multi-repo (L5-2c): a deferred setup's result when its root needs a repair
 * the user must confirm. Unlike a cancellation (`null`), the Git setup stays
 * pending until the repair completes or the worktree is torn down.
 */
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

/**
 * Multi-repo (L5-2c): the host's effects for every checkout, the root and
 * each group's; the lifecycle comes with the create that runs them.
 */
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

/** Multi-repo (L5-2c): every member, including the root and group ones. */
export interface MultiRepoWorktreeCreatePorts<
  T extends WorktreeCreateTypes,
  Response,
  Issue,
> extends MultiRepoWorktreeCreateHostPorts<T, Issue> {
  lifecycle: WorktreeCreateLifecyclePort<T, Response, Issue> & {
    /**
     * A synchronous create's root setup failure, recorded before phase B: it
     * never names a member repository, as phase B's failures may.
     */
    rootFailureHealthIssue(error: Error): T['healthIssue'];
  };
}

// ---------------------------------------------------------------------------
// Multi-repo scope (CAN-10719, CAN-10699)
// ---------------------------------------------------------------------------

/**
 * What a multi-repository create admitted, checked again before its
 * reservation and before promotion: the project's organization owner, and
 * the checkout each selected member maps to. Both hosts decide drift here;
 * each supplies only its reads.
 */
export interface MultiRepoCreateScope {
  /** The owning organization project's key; null for a personal project. */
  readonly owner: string | null;
  /** The request selected every repository, so one added since counts too. */
  readonly allRepositories: boolean;
  /** Each selected member's checkout group, by member id. */
  readonly checkouts: ReadonlyMap<
    string,
    { readonly dirName: string; readonly repoPath: string }
  >;
}

/** A host's read of the scope's facts, as they are now. */
export interface MultiRepoCreateScopeRead {
  readonly owner: string | null;
  readonly repos: readonly MemberCheckoutRepo[];
}

/** The admitted scope, and the host read a check compares it with. */
export interface MultiRepoCreateScopeCheck {
  readonly admitted: MultiRepoCreateScope;
  read(): Promise<MultiRepoCreateScopeRead>;
}

/** `selectedIds` absent: the request selected every repository. */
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

/** What changed since admission: the owner, a selected member's checkout, or nothing. */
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
  // #15432 review F1: an all-repositories row would claim one added since.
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

/**
 * Before the reservation, a changed scope is refused before any effect, so a
 * keyed create's key is freed and a refreshed retry admits the new scope.
 */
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

/** CAN-10709: what one repository's reads say about a requested existing branch. */
export interface ExistingBranchFact {
  readonly local: boolean;
  readonly remote: boolean;
  /** False when the fetch failed and the refs read are the ones it had. */
  readonly originRefreshed: boolean;
  /** The checkout that has the branch checked out, if any. */
  readonly checkedOutAt?: string;
}

/** CAN-10906: what a fetch of origin left a checkout knowing of a branch. */
export type BranchFactsAfterFetch = Pick<
  ExistingBranchFact,
  'local' | 'remote' | 'originRefreshed'
>;

/**
 * CAN-10906: the refusal for an existing branch a checkout lacks when its
 * origin couldn't be checked. One string, so both hosts say the same.
 */
export function originUncheckedRefusal(
  branch: string,
  repository: string,
): string {
  // UX writing: what happened, then what to do; the repository's name, not
  // its path, as the CAN-10709 messages name no path.
  return `Couldn't check origin for branch "${branch}" in "${repository}". Try again when origin is reachable.`;
}

/**
 * CAN-10906: whether a repaired checkout reuses its existing branch, from
 * the facts its fetch left. Every checkout a create made had the branch
 * locally, so one it lacks was deleted since. It is made new only when origin
 * is known to lack it too: the fetch refreshed origin, or there is no origin.
 * Otherwise origin may have it, and the checkout is refused rather than
 * started from HEAD.
 */
export function reusesExistingBranch(
  fact: BranchFactsAfterFetch,
  branch: string,
  repository: string,
): boolean {
  if (fact.local || fact.remote) return true;
  if (!fact.originRefreshed)
    throw new Error(originUncheckedRefusal(branch, repository));
  return false;
}

/**
 * CAN-10709: both hosts' pre-key decision for a multi-repository
 * `existingBranch` create, over every selected checkout's facts. Missing
 * first, as the single-repository check; then checked out. The messages
 * name no path. Answers, per checkout, whether it has the branch.
 */
export function assertExistingBranchUsable<K>(
  facts: ReadonlyMap<K, ExistingBranchFact>,
  branch: string,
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
  return new Map(
    [...facts].map(([key, fact]) => [key, fact.local || fact.remote]),
  );
}

// ---------------------------------------------------------------------------
// Claim and reserve
// ---------------------------------------------------------------------------

const MAX_RESERVATION_ATTEMPTS = 8;

function normalizeError(error: unknown): Error {
  return error instanceof Error || isNativeError(error)
    ? error
    : new Error(String(error));
}

export interface WorktreeReservationPlan {
  workspaceId: string;
  /** Caller-known ids; a non-UUID one is a taken name. */
  existingWorktreeIds?: readonly string[];
  /** An archive restore's offered UUID (any value; only a UUID restores). */
  restoreWorktreeId?: string;
  claimedWorktreeId?: string;
  claimedWorktreeName?: string;
  sidebarItemGroupId?: string;
  expectedRevision?: number;
  /** A keyed create's attempt. */
  keyed?: W5KeyedAttempt;
  /** A containing boundary's attempt. */
  boundaryAttempt?: W5KeyedAttempt;
  /** Multi-repo (CAN-10719): checked before the first claim. */
  scope?: MultiRepoCreateScopeCheck;
}

export interface WorktreeReservation<
  T extends WorktreeCreateTypes,
  C extends WorktreeClaim,
> {
  claim: C;
  worktree: T['worktree'];
}

/**
 * Claims an identity and reserves its `git-pending` row. A refused, occupied
 * or colliding candidate frees its claim and the next name is tried, up to
 * eight times. A keyed or boundary attempt whose every claim was removed
 * before any write began confirms its effects absent, so its key releases.
 */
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
  // Claims (CAN-6957): a UUID claim becomes the worktree id when no row
  // holds it and its owned storage is clean, so a client's pending row keeps
  // its id; a name claim becomes the checkout folder's name, which is the
  // display name, when it is generator-shaped for this host's mode and free.
  // A name-shaped `claimedWorktreeId` is a name claim. Anything else falls
  // back to a generated id or name. A restore keeps its own identity and
  // naming, and a name claim never skips `isCandidateUsable`.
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
          // Kept across attempts: a rejected name frees its reservation,
          // and a taken UUID falls back inside the reservation.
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
        // Preserve unproved material, but keep trying other available ids.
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
      // An occupied checkout is a placement check: the next name is tried,
      // and nothing there is touched.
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
        // Reconciliation can fail after the row is durable. Only remove the
        // reservation when an authoritative read confirms it is unregistered.
        await ports.claim.removeIfUnregistered(claim);
        throw error;
      }

      if (!collision) return { claim, worktree };

      await discardCandidate();
      candidateNames.add(claim.displayName);
    } catch (error) {
      // Only keyed creates add cleanup for thrown pre-publication probes;
      // unkeyed candidate-probe, refusal and collision cleanup stays local.
      if (
        !publicationStarted() &&
        reservationAttempt &&
        (keyed || ports.step.isLocalSandboxRefusal(error))
      ) {
        let removed = false;
        try {
          await removeEmptyClaim();
          removed = true;
        } catch {
          // Failed cleanup retains uncertainty, but never replaces the cause.
        }
        if (removed && candidatesCleaned)
          throw reservationAttempt.confirmEffectsAbsent(normalizeError(error));
      }
      throw error;
    }
  }

  const exhausted = new Error(
    `Failed to reserve a unique worktree id after ${MAX_RESERVATION_ATTEMPTS} attempts`,
  );
  // Every rejected candidate was removed and every collision decision returned.
  throw candidatesCleaned && keyed
    ? keyed.confirmEffectsAbsent(exhausted)
    : exhausted;
}

// ---------------------------------------------------------------------------
// Single-repository setup (phase B)
// ---------------------------------------------------------------------------

export interface SingleRepoWorktreeCreatePlan {
  /** The reserved checkout. */
  target: WorktreeCreateTarget;
  /** The reserved row's incarnation. */
  createdAt: string;
  /** The reserved row's branch: the requested or default name. */
  reservedBranchName: string;
  existingBranch: string | null;
  suggestedBranch: string | null;
  /** The explicit, existing or suggested branch; null is the default name. */
  requestedBranch: string | null;
  existingBranchNamespace?: 'local' | 'origin';
  /** The admitted base; null starts from the repository default. */
  base: WorktreeCreateBase | null;
  /** The picker's exact base: resolved again before the add. */
  reresolveExactBase: boolean;
  /** Archive restore: the exact start point without a base. */
  defaultStartPoint?: string;
  /** Run setup in the project's queue and return the pending response. */
  deferred: boolean;
}

/** Records a reserved create's phase, or its recovery after a failure. */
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

/** What phase B's shared frame runs around a create's checkouts. */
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
  /** Deferred setup promotes only the reservation it still holds. */
  readonly deferred: boolean;
  /** Removes what the setup added and consumes its cancellation. */
  readonly cancel: () => Promise<null>;
}

/**
 * Phase B after a create's checkouts, for both kinds: the lifecycle to
 * promotion and readiness, and the failure record. `checkout` adds the
 * checkouts and returns their promotion, or null once it has cancelled.
 */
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

    // Begin before the promotion write so no snapshot shows the row ready
    // with no setup phase; it ends when the post-create setup settles.
    endReadyProjection = lifecycle.beginReadyProjection();
    // A create that enforces no reservation promotes whatever row holds the id.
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
    // A thrown write cannot prove staleness; false confirms the reservation is gone.
    const marked = await recordCreatePhase(
      decisions,
      ref,
      undefined,
      true,
      healthIssue,
    ).catch((phaseError: unknown) => {
      storageUnavailable ||= lifecycle.isStorageUnavailable(phaseError);
      // A failed recovery write cannot promote an unrelated Git defect to
      // an external overload, or hide unreadable records behind one.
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

/**
 * A single-repository create after its reservation: the checkout's parent,
 * then setup (phase B) inline or, deferred, in the project's serial queue
 * behind a pending response. Phase B records `git-setup`, chooses the add
 * mode, adds the checkout, refuses a branch Git renamed, then runs the
 * lifecycle to promotion and readiness. A cancellation removes what it
 * added; a failure records the row recovery-required with a health issue.
 */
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

        // The picker ref may disappear while the reservation waits for Git
        // setup. Resolve again here. Git uses the full ref for tracking and
        // setup verifies the resulting checkout against the observed commit.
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

// ---------------------------------------------------------------------------
// Multi-repository checkouts (L5-2c-b1)
// ---------------------------------------------------------------------------

/** A multi-repo checkout's admitted add inputs; the host resolved each. */
export interface MultiRepoCheckout {
  readonly target: WorktreeCreateTarget;
  /** The repository's path text, quoted in restore refusals. */
  readonly repoPathText: string;
  /** The base worktree's start point for this checkout. */
  readonly base?: {
    readonly startPoint: string;
    readonly trackingRef?: string;
  };
  /** Archive restore: the exact start point without a base. */
  readonly defaultStartPoint?: string;
  /** Restore validation: whether the restored branch was found here. */
  readonly restoredBranchExpected?: boolean;
  /** Admission's read (CAN-10719): whether the existing branch was found here. */
  readonly existingBranchFound?: boolean;
}

/** A checkout group: its owner's checkout, shared by every member. */
export interface MultiRepoMemberCheckout extends MultiRepoCheckout {
  /** The owner's name, quoted in refusals. */
  readonly name: string;
  /** Every member the group's checkout serves. */
  readonly memberIds: readonly string[];
}

interface MultiRepoCheckoutPlanBase {
  /** The reserved row. */
  readonly ref: ReservedWorktreeTarget;
  readonly existingBranch: string | null;
  readonly suggestedBranch: string | null;
  /** Set when the create starts from a base worktree; each checkout needs a base. */
  readonly baseWorktreeName: string | null;
  /** The checkout groups, in config order. */
  readonly members: readonly MultiRepoMemberCheckout[];
}

export interface MultiRepoRootPlan extends MultiRepoCheckoutPlanBase {
  readonly reservedBranchName: string;
  /** The explicit, existing or suggested branch; null is the default name. */
  readonly requestedBranch: string | null;
  readonly explicitBranch: string | null;
  /** Quoted when no shared branch name is free. */
  readonly projectName: string;
  /** The root; `source` is absent for a project without a source repository. */
  readonly root: {
    readonly target: WorktreeCreateTarget;
    readonly source?: Omit<MultiRepoCheckout, 'target'>;
  };
  /** The create tracks per-repository bases. */
  readonly trackedBase: boolean;
  /** Repair blocking root issues instead of answering needs-repair. */
  readonly repairRoot: boolean;
  readonly restoreClaudeMd: boolean;
}

export type MultiRepoRootSetup<Issue> = {
  readonly branchName: string;
  /** The root checkout's branch; null without a source repository. */
  readonly rootBranchName: string | null;
  readonly reusedSuggestedBranch: boolean;
} & (
  | { readonly status: 'ready' }
  | { readonly status: 'needs-repair'; readonly repairIssues: Issue[] }
);

export interface MultiRepoMemberCheckoutPlan extends MultiRepoCheckoutPlanBase {
  /** The branch every group checks out. */
  readonly branchName: string;
  /** Filled per member as each add returns; cancelled-setup cleanup reads it. */
  readonly createdRepoBranches: Map<string, string>;
  /** A failure's source classification, merged when every group shares one. */
  sourceFailure(reason: unknown): object | undefined;
  /** A snapshot refusal's code, kept when every group was refused. */
  snapshotRefusalCode(reason: unknown): string | undefined;
  /** Checked once every add settles, before any failure is reported. */
  shouldContinue(): Promise<boolean>;
}

type MultiRepoCheckoutPorts<T extends WorktreeCreateTypes, Issue> = Pick<
  MultiRepoWorktreeCreateHostPorts<T, Issue>,
  'decisions' | 'git' | 'branchFacts' | 'dirs' | 'rootFiles'
>;

/**
 * A multi-repo create's root: with a source repository, its checkout in the
 * restored, suggested, base or default mode, then its managed files; without
 * one, an empty folder. Answers needs-repair for blocking root issues the
 * create may not repair.
 */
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

/**
 * A multi-repo create's checkout groups, one `git worktree add` each (Git
 * refuses a branch in a second worktree of one repository), concurrently.
 * A cancellation wins over failures; one failure rethrows; several combine in
 * config order.
 */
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
        // CAN-10719: a branch found here at admission and gone now is never
        // created again from the default.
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
  /** Run setup in the project's queue and return the pending response. */
  readonly deferred: boolean;
  /** CAN-10719: checked again after the checkouts, before promotion. */
  readonly scope?: MultiRepoCreateScopeCheck;
}

/**
 * A multi-repository create after its reservation. Deferred, the root setup
 * and checkout groups run in phase B behind a pending response, and a root
 * needing repair leaves the setup pending (`WORKTREE_CREATE_NEEDS_REPAIR`).
 * Synchronous, the root setup runs first: a failure records the row
 * recovery-required, and a root needing repair answers through `respond`.
 */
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
            // The root's branch is added by now; cleanup deletes it.
            rootBranchName = root.rootBranchName;
            return await cancel();
          }
          if (root.status === 'needs-repair') {
            // The checkout stays for an explicit repair; no group is added.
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
        // CAN-10719: a scope changed since admission leaves the row
        // recovery-required instead of promoting it. After the checkouts a
        // failed read is untyped too: a typed refusal would claim no effect.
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
