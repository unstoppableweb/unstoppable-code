// ---------------------------------------------------------------------------
// The sandboxes worktree and Cowork cloud runs work in (CAN-6672 part 3,
// plan CP-29): that place's own, beside its chats.
//
// - A worktree run works in the worktree's current sandbox. Its incarnation
//   wakes a sleeping one through the worktree's Git control session, as a
//   chat's paid wake does, under the worktree's execution claim, so an
//   archive or recovery never passes its fence while the wake is in flight.
//   A worktree that is archived, being recovered or combined, or whose
//   sandbox Core lost, refuses the run.
// - A Cowork run works in its project's shared sandbox, woken through the
//   project's newest chat on it.
// - Both check the run's person still owns the place (the account Core
//   bills) and that its owner can pay for a wake, as a chat's wake does.
//   The runner's own RUN lease then keeps the sandbox up beside the chats'.
// - A worktree's GitHub repositories name its run's credential window
//   (CAN-6739).
// - A local worktree's run (CAN-6869) pins the head it pushed: after the
//   wake, the worktree's checkout is fast-forwarded to it through its Git
//   session, and an incarnation that starts the run runs at exactly that head or not at
//   all.
// ---------------------------------------------------------------------------

import 'server-only';
import { PIPELINE_SANDBOX_MEMORY_BYTES_PER_VCPU } from '@canopy/pipeline-interop/sandbox-size';
import { CoreApiError, type CoreFacade } from '@/lib/agentic-core/core-facade';
import { prisma } from '@/lib/prisma';
import type { CloudRunPinnedHead } from './cloud-run-location';
import type { CloudRunActionOutcome } from './cloud-run-supervision';
import type {
  CloudRunHostSandboxes,
  CloudRunPlacement,
} from './cloud-run-supervisor-core';
import { cloudRunCoreOutcome } from './cloud-run-supervisor-core';
import type { CloudRunIncarnationRef } from './cloud-run-supervisor';

type Placed = Pick<CloudRunPlacement, 'coreContextAccountId' | 'location'>;

/**
 * A worktree or project that can't host the run, said for the run's person:
 * a refusal that ends the run shows it there (CAN-6869).
 */
function refused(message: string): CloudRunActionOutcome {
  return { ok: false, error: 'refused', message, shown: true };
}

function transient(message: string): CloudRunActionOutcome {
  return { ok: false, error: 'transient', message };
}

/** The worktree facts a run's wake reads, for the run's person. */
interface HostWorktree {
  readonly id: number;
  readonly userId: number;
  readonly runnable: boolean;
  readonly sandboxId: string | null;
  readonly gitSessionId: string | null;
  readonly lifecycleRevision: number;
  readonly ownerOrganization: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  /** The root repository's mount folder. */
  readonly mount: string | null;
  /** Its GitHub repositories, as `owner/name` (CAN-6739). */
  readonly repositories: readonly string[];
  /** The root repository's Core `repoId`; null before its checkout is ready. */
  readonly rootRepoId: string | null;
}

/** A worktree's root checkout, as its Git session samples it (CAN-6869). */
export interface HostCheckout {
  /** Null when HEAD is detached. */
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly dirty: boolean;
}

/** The Cowork project facts a run's wake reads, for the run's person. */
interface HostProject {
  readonly userId: number;
  readonly runnable: boolean;
  readonly sandboxId: string | null;
  readonly ownerOrganization: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  /** The session of the project's newest live chat, which runs in its sandbox. */
  readonly chatSessionId: string | null;
}

/** What the host sandboxes read and claim; Prisma and the cloud services in production. */
export interface CloudRunHostSandboxSource {
  worktree(placed: Placed): Promise<HostWorktree | null>;
  project(placed: Placed): Promise<HostProject | null>;
  /** Null when the owner may wake it; else why not. */
  spendRefusal(
    userId: number,
    ownerOrganization: HostWorktree['ownerOrganization'],
  ): Promise<string | null>;
  /**
   * Runs `wake` under the worktree's execution claim: null when the claim
   * was refused, with the reason.
   */
  claimed<T>(
    worktree: HostWorktree,
    idempotencyKey: string,
    wake: () => Promise<T>,
  ): Promise<
    | { readonly ok: true; readonly value: T }
    | {
        readonly ok: false;
        readonly reason: string;
      }
  >;
  /**
   * The worktree's root checkout through its Git session, without waking
   * it (the run's wake just did); null when it can't be read.
   */
  checkout(
    accountId: string,
    worktree: HostWorktree,
  ): Promise<HostCheckout | null>;
  /**
   * Fast-forwards the root checkout from its upstream, as the chat panel's
   * Pull does, under `key`: a resent key never pulls twice.
   */
  pull(
    accountId: string,
    worktree: HostWorktree,
    expected: { readonly branch: string; readonly headSha: string },
    key: string,
  ): Promise<CloudRunActionOutcome>;
}

/** Claim refusals a later attempt can pass: a stale read, a full list. */
const CLAIM_RETRYABLE: ReadonlySet<string> = new Set([
  'stale-lifecycle',
  'stale-sandbox',
  'claims-full',
  'claims-unreadable',
]);

export function createCloudRunHostSandboxes(deps: {
  readonly core: Pick<CoreFacade, 'getSandbox' | 'listSessionFiles'>;
  readonly source: CloudRunHostSandboxSource;
}): CloudRunHostSandboxes {
  /** Core's state of the place's sandbox, read without waking it. */
  /**
   * Core's state of the place's sandbox, read without waking it, and its
   * memory when Core states its size (`memoryMb`, else 2 GiB per vCPU, as a
   * run sandbox's size is reckoned).
   */
  async function stateOf(
    accountId: string,
    sandboxId: string,
  ): Promise<{
    readonly state: 'awake' | 'asleep' | 'lost';
    readonly memoryBytes: number | null;
  }> {
    try {
      const detail = await deps.core.getSandbox(accountId, sandboxId);
      const memoryBytes =
        detail.memoryMb !== undefined
          ? detail.memoryMb * 1024 * 1024
          : detail.vcpus !== undefined
            ? detail.vcpus * PIPELINE_SANDBOX_MEMORY_BYTES_PER_VCPU
            : null;
      if (
        detail.status === 'DELETED' ||
        (detail.status === 'FAILED' &&
          detail.errorCode === 'SANDBOX_RECOVERY_NEEDED')
      )
        return { state: 'lost', memoryBytes };
      return {
        state: detail.status === 'READY' ? 'awake' : 'asleep',
        memoryBytes,
      };
    } catch (error) {
      if (error instanceof CoreApiError && error.status === 404)
        return { state: 'lost', memoryBytes: null };
      throw error;
    }
  }

  /** A wake through one of the sandbox's sessions: a non-paged root listing. */
  async function wakeThrough(accountId: string, sessionId: string) {
    await deps.core.listSessionFiles(accountId, sessionId, {
      path: '.',
      depth: 0,
      wake: true,
    });
  }

  /**
   * Moves a local worktree's run to the head it pushed (CAN-6869), after
   * the wake and before the runner starts. An incarnation that starts the
   * run, the first or any later one before a handoff was stored, runs at
   * exactly that head: the checkout must be on the branch, clean, and one
   * behind it is fast-forwarded from GitHub. One that resumes the run from
   * its handoff goes on from where the run left the checkout (its own
   * commits and changes move it), only fast-forwarding a clean one.
   */
  async function toPinnedHead(
    ref: CloudRunIncarnationRef,
    accountId: string,
    worktree: HostWorktree,
    head: CloudRunPinnedHead,
  ): Promise<CloudRunActionOutcome> {
    const first = ref.resumes !== true;
    const checkout = await deps.source.checkout(accountId, worktree);
    if (checkout === null)
      return transient("The run's worktree checkout can't be read yet.");
    if (checkout.branch !== head.branch)
      return refused(
        `The run's cloud worktree is on ${checkout.branch ?? 'a detached HEAD'}, not ${head.branch}.`,
      );
    // A run that starts runs exactly the pushed snapshot: uncommitted
    // files in the cloud worktree aren't part of it, even at that head.
    if (checkout.dirty)
      return first
        ? refused(
            "The run's cloud worktree has uncommitted changes, so it can't run the pushed head as it is. Commit or discard them there, then run again.",
          )
        : { ok: true };
    if (checkout.headSha === head.headSha) return { ok: true };
    if (checkout.headSha === null)
      return first
        ? refused("The run's cloud worktree has no commit checked out.")
        : { ok: true };
    const pulled = await deps.source.pull(
      accountId,
      worktree,
      { branch: head.branch, headSha: checkout.headSha },
      `cloud-run-head:${ref.incarnationId}`,
    );
    if (!first)
      return pulled.ok || pulled.error === 'refused' ? { ok: true } : pulled;
    if (!pulled.ok) return pulled;
    const after = await deps.source.checkout(accountId, worktree);
    // Unreadable is not moved: the next attempt replays the pull's receipt
    // and reads again.
    if (after === null)
      return transient("The run's worktree checkout can't be read yet.");
    // Something written in the cloud worktree while it pulled isn't the
    // pushed snapshot either.
    if (after.dirty)
      return refused(
        "The run's cloud worktree has uncommitted changes, so it can't run the pushed head as it is. Commit or discard them there, then run again.",
      );
    if (after.headSha === head.headSha && after.branch === head.branch)
      return { ok: true };
    return refused(
      `${head.branch} on GitHub moved past the pushed head, or the cloud worktree has commits it doesn't. Run again from an up-to-date branch.`,
    );
  }

  return {
    async mount(placed) {
      if (placed.location?.kind !== 'worktree') return null;
      return (await deps.source.worktree(placed))?.mount ?? null;
    },

    async repositories(placed) {
      if (placed.location?.kind !== 'worktree') return [];
      return (await deps.source.worktree(placed))?.repositories ?? [];
    },

    async wake(ref: CloudRunIncarnationRef, placed) {
      const location = placed.location;
      const accountId = placed.coreContextAccountId;
      try {
        if (location?.kind === 'worktree') {
          const worktree = await deps.source.worktree(placed);
          if (worktree === null || !worktree.runnable)
            return refused("The run's worktree can't run workflows now.");
          if (worktree.sandboxId === null)
            return refused("The run's worktree has no sandbox yet.");
          const sandboxId = worktree.sandboxId;
          const why = await deps.source.spendRefusal(
            worktree.userId,
            worktree.ownerOrganization,
          );
          if (why !== null) return refused(why);
          const { state, memoryBytes } = await stateOf(accountId, sandboxId);
          // The place's own sandbox's memory, which sizes the runner.
          const woken = {
            ok: true as const,
            sandboxId,
            ...(memoryBytes === null ? {} : { memoryBytes }),
          };
          if (state === 'lost')
            return refused("The run's worktree sandbox was lost.");
          const sessionId = worktree.gitSessionId;
          if (sessionId === null)
            return state === 'awake' && location.head === undefined
              ? woken
              : refused("The run's worktree has no session to wake it.");
          // A READY sandbox may have outlived its provider session, which
          // a process start doesn't renew: wake through the session anyway.
          const claimed = await deps.source.claimed(
            worktree,
            `cloud-run:${ref.incarnationId}`,
            () => wakeThrough(accountId, sessionId),
          );
          if (!claimed.ok)
            return CLAIM_RETRYABLE.has(claimed.reason)
              ? transient(`The worktree is busy (${claimed.reason}).`)
              : refused(`The worktree can't run work (${claimed.reason}).`);
          if (location.head !== undefined) {
            const aligned = await toPinnedHead(
              ref,
              accountId,
              worktree,
              location.head,
            );
            if (!aligned.ok) return aligned;
          }
          return woken;
        }
        if (location?.kind === 'cowork') {
          const project = await deps.source.project(placed);
          if (project === null || !project.runnable)
            return refused("The run's project can't run workflows now.");
          if (project.sandboxId === null)
            return refused(
              "The run's project has no sandbox yet. Start a chat in it first.",
            );
          const sandboxId = project.sandboxId;
          const why = await deps.source.spendRefusal(
            project.userId,
            project.ownerOrganization,
          );
          if (why !== null) return refused(why);
          const { state, memoryBytes } = await stateOf(accountId, sandboxId);
          // The place's own sandbox's memory, which sizes the runner.
          const woken = {
            ok: true as const,
            sandboxId,
            ...(memoryBytes === null ? {} : { memoryBytes }),
          };
          if (state === 'lost')
            return refused("The run's project sandbox was lost.");
          if (project.chatSessionId === null)
            return state === 'awake'
              ? woken
              : refused(
                  "The run's project has no chat to wake its sandbox. Start a chat in it first.",
                );
          // As for a worktree: READY doesn't mean its session is current.
          await wakeThrough(accountId, project.chatSessionId);
          return woken;
        }
        return refused('The run has its own sandbox.');
      } catch (error) {
        return cloudRunCoreOutcome(error);
      }
    },
  };
}

/**
 * The chat a Cowork run wakes its project's sandbox through: the project's
 * newest live chat. Cowork chats run in the project's shared sandbox and
 * have no worktree; they never record a sandbox binding (that is a
 * worktree chat's), so the lookup doesn't filter on one.
 */
export function cloudRunCoworkWakeChatQuery(workspaceId: number) {
  return {
    where: {
      workspaceId,
      cloudWorktreeId: null,
      archivedAt: null,
      purgedAt: null,
      provisioningState: 'READY',
    },
    orderBy: { updatedAt: 'desc' },
  } as const;
}

/** The worktree execution-claim store a run's wake goes through. */
export interface CloudRunWorktreeClaimStore {
  admit(request: {
    readonly userId: number;
    readonly worktreeId: number;
    readonly kind: 'files';
    readonly sandboxId: string;
    readonly lifecycleRevision: number;
    readonly idempotencyKey: string;
    readonly now: Date;
  }): Promise<
    | {
        readonly kind: 'admitted' | 'replayed';
        readonly claim: { readonly id: string };
      }
    | { readonly kind: 'refused'; readonly reason: string }
  >;
  /** False when the claim is gone (the worktree's lifecycle moved on). */
  mark(worktreeId: number, claimId: string, at: Date): Promise<boolean>;
  settle(worktreeId: number, claimId: string): Promise<unknown>;
}

/**
 * Runs a wake under the worktree's execution claim, as a chat's claimed
 * call does: a retry of the same incarnation's wake (same key) rides the
 * claim its first attempt admitted and leaves settling it to that attempt;
 * only the attempt that admitted the claim settles it.
 */
export function cloudRunWorktreeClaim(
  store: CloudRunWorktreeClaimStore,
): CloudRunHostSandboxSource['claimed'] {
  return async (worktree, idempotencyKey, wake) => {
    if (worktree.sandboxId === null)
      return { ok: false, reason: 'stale-sandbox' };
    const now = new Date();
    const admission = await store.admit({
      userId: worktree.userId,
      worktreeId: worktree.id,
      // The wake is a file listing that may wake the sandbox, as a
      // chat's waking file call is claimed.
      kind: 'files',
      sandboxId: worktree.sandboxId,
      lifecycleRevision: worktree.lifecycleRevision,
      idempotencyKey,
      now,
    });
    if (admission.kind === 'refused')
      return { ok: false, reason: admission.reason };
    const { claim } = admission;
    const owned = admission.kind === 'admitted';
    try {
      if (!(await store.mark(worktree.id, claim.id, now)))
        return { ok: false, reason: 'stale-lifecycle' };
      return { ok: true, value: await wake() };
    } finally {
      if (owned) await store.settle(worktree.id, claim.id);
    }
  };
}

/** The production source: Prisma rows and the cloud services chats use. */
export const PRISMA_CLOUD_RUN_HOST_SANDBOX_SOURCE: CloudRunHostSandboxSource = {
  async worktree(placed) {
    if (placed.location?.kind !== 'worktree') return null;
    const row = await prisma.cloudWorktree.findUnique({
      where: { externalId: placed.location.worktreeId.toLowerCase() },
      select: {
        id: true,
        state: true,
        archivedAt: true,
        purgedAt: true,
        coreSandboxId: true,
        gitCoreSessionId: true,
        lifecycleRevision: true,
        sandboxRecoveryNeededAt: true,
        recoveryProgress: true,
        activeCombineId: true,
        cloudWorkspace: {
          select: {
            externalId: true,
            archivedAt: true,
            purgedAt: true,
            account: {
              select: { userId: true, coreContextAccountId: true },
            },
            ownerOrganization: { select: { id: true, externalId: true } },
          },
        },
        repositories: {
          select: {
            mountPath: true,
            ordinal: true,
            coreRepoId: true,
            cloudWorkspaceRepository: {
              select: {
                subdirectoryName: true,
                ordinal: true,
                provider: true,
                host: true,
                ownerLogin: true,
                repoName: true,
              },
            },
          },
        },
      },
    });
    // Only the run's person's worktree, in the project its start pinned.
    if (
      row === null ||
      row.purgedAt !== null ||
      row.cloudWorkspace.purgedAt !== null ||
      row.cloudWorkspace.externalId !== placed.location.projectId ||
      row.cloudWorkspace.account.coreContextAccountId !==
        placed.coreContextAccountId
    )
      return null;
    const [root] = [...row.repositories].sort(
      (a, b) =>
        (a.ordinal ?? a.cloudWorkspaceRepository.ordinal) -
        (b.ordinal ?? b.cloudWorkspaceRepository.ordinal),
    );
    return {
      id: row.id,
      userId: row.cloudWorkspace.account.userId,
      runnable:
        row.state === 'READY' &&
        row.archivedAt === null &&
        row.cloudWorkspace.archivedAt === null &&
        row.activeCombineId === null &&
        row.recoveryProgress === null &&
        row.sandboxRecoveryNeededAt === null,
      sandboxId: row.coreSandboxId,
      gitSessionId: row.gitCoreSessionId,
      lifecycleRevision: row.lifecycleRevision,
      ownerOrganization: row.cloudWorkspace.ownerOrganization,
      mount:
        root === undefined
          ? null
          : (root.mountPath ?? root.cloudWorkspaceRepository.subdirectoryName),
      rootRepoId: root?.coreRepoId ?? null,
      repositories: row.repositories.flatMap(({ cloudWorkspaceRepository }) =>
        cloudWorkspaceRepository.provider === 'GITHUB' &&
        cloudWorkspaceRepository.host.toLowerCase() === 'github.com'
          ? [
              `${cloudWorkspaceRepository.ownerLogin}/${cloudWorkspaceRepository.repoName}`,
            ]
          : [],
      ),
    };
  },

  async project(placed) {
    if (placed.location?.kind !== 'cowork') return null;
    const row = await prisma.cloudWorkspace.findUnique({
      where: { externalId: placed.location.projectId.toLowerCase() },
      select: {
        id: true,
        archivedAt: true,
        purgedAt: true,
        executionKind: true,
        coreSandboxId: true,
        account: { select: { userId: true, coreContextAccountId: true } },
        ownerOrganization: { select: { id: true, externalId: true } },
      },
    });
    if (
      row === null ||
      row.purgedAt !== null ||
      row.executionKind !== 'COWORK' ||
      row.account.coreContextAccountId !== placed.coreContextAccountId
    )
      return null;
    const chat =
      row.coreSandboxId === null
        ? null
        : await prisma.cloudChat.findFirst({
            ...cloudRunCoworkWakeChatQuery(row.id),
            select: { coreAgentSessionId: true },
          });
    return {
      userId: row.account.userId,
      runnable: row.archivedAt === null,
      sandboxId: row.coreSandboxId,
      ownerOrganization: row.ownerOrganization,
      chatSessionId: chat?.coreAgentSessionId ?? null,
    };
  },

  async spendRefusal(userId, ownerOrganization) {
    const { wakeSpendabilityFailure } =
      await import('@/lib/cloud/cloud-session-sandbox-access');
    // A cloud run's compute is always paid with credits (settlement debits
    // it), so the own-key allowance must not admit it at 0 credits.
    const failure = await wakeSpendabilityFailure(
      userId,
      { ownerOrganization },
      { cloudRun: true },
    );
    if (failure === null) return null;
    return "The run's owner can't start this sandbox now.";
  },

  async claimed(worktree, idempotencyKey, wake) {
    const {
      admitWorktreeExecutionClaim,
      markWorktreeExecutionClaimDispatched,
      settleWorktreeExecutionClaim,
    } = await import('@/lib/cloud/cloud-worktree-store');
    return cloudRunWorktreeClaim({
      admit: admitWorktreeExecutionClaim,
      mark: markWorktreeExecutionClaimDispatched,
      settle: settleWorktreeExecutionClaim,
    })(worktree, idempotencyKey, wake);
  },

  async checkout(accountId, worktree) {
    if (worktree.gitSessionId === null || worktree.rootRepoId === null)
      return null;
    const { getCoreFacade } = await import('@/lib/agentic-core/core-facade');
    try {
      const status = await getCoreFacade().getSessionGitStatus(
        accountId,
        worktree.gitSessionId,
        { key: 'cloud', wake: false, repoId: worktree.rootRepoId },
      );
      const entry = status.repositories.find(
        (repository) => repository.repoId === worktree.rootRepoId,
      );
      return entry?.state === 'OK'
        ? { branch: entry.branch, headSha: entry.headSha, dirty: entry.dirty }
        : null;
    } catch (error) {
      if (error instanceof CoreApiError) return null;
      throw error;
    }
  },

  async pull(accountId, worktree, expected, key) {
    if (worktree.gitSessionId === null || worktree.rootRepoId === null)
      return refused("The run's worktree has no checkout to pull into.");
    const { getCoreFacade } = await import('@/lib/agentic-core/core-facade');
    return cloudRunCheckoutPull(
      getCoreFacade(),
      accountId,
      worktree.gitSessionId,
      worktree.rootRepoId,
      expected,
      key,
    );
  },
};

/** What a pinned head's pull reads of Core's git operations. */
type CloudRunPullCore = Pick<CoreFacade, 'postSessionGitPull'>;

/**
 * A pull refused only because a read lease (a status sample) held the
 * worktree: it ran nothing, and Core keeps that refusal under its key, as
 * the chat panel's git actions find (`cloud-worktree-git-actions.ts`).
 */
function readLeaseConflict(error: unknown): boolean {
  if (
    !(error instanceof CoreApiError) ||
    error.code !== 'SANDBOX_LEASE_CONFLICT'
  )
    return false;
  const { metadata } = error;
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    Reflect.get(metadata, 'blockingLeaseMode') === 'READONLY'
  );
}

/**
 * Core's busy answers (`cloud-worktree-git-actions.ts` reads them the same
 * way): another Git action's lease, a command still being stopped, or the
 * sandbox's GitHub sign-in being changed. Each ends on its own.
 */
const PULL_BUSY_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_LEASE_CONFLICT',
  'SANDBOX_COMMAND_TERMINATION_PENDING',
  'SANDBOX_GITHUB_AUTH_CONFLICT',
  'WORKSPACE_VM_BUSY',
]);

/** Core's settled pull receipts that didn't move the checkout. */
const TERMINAL_UNSUCCESSFUL: ReadonlySet<string> = new Set([
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
]);

/** Core's codes for a pull that can't fast-forward, or has no upstream. */
const PULL_REFUSED_CODES: ReadonlySet<string> = new Set([
  'GIT_PULL_NOT_FAST_FORWARD',
  'GIT_HEAD_MISMATCH',
  'GIT_BRANCH_MISMATCH',
  'GIT_HEAD_DETACHED',
  'GIT_UPSTREAM_GONE',
  'GIT_NO_UPSTREAM',
]);

/**
 * One keyed fast-forward pull of a worktree's checkout (CAN-6869), waking
 * nothing more (the run's wake did): a pull Core still runs is transient,
 * and the next attempt under the same key follows it rather than pulling
 * again; one that can't fast-forward is refused.
 */
export async function cloudRunCheckoutPull(
  core: CloudRunPullCore,
  accountId: string,
  sessionId: string,
  repoId: string,
  expected: { readonly branch: string; readonly headSha: string },
  key: string,
  now: () => number = Date.now,
): Promise<CloudRunActionOutcome> {
  const post = (attempt: string) =>
    core.postSessionGitPull(
      accountId,
      sessionId,
      attempt,
      {
        repoId,
        expectedHeadSha: expected.headSha,
        expectedBranch: expected.branch,
      },
      { wake: true, waitMs: 20_000 },
    );
  // Core keeps every outcome under its key, so a pull that failed for a
  // reason that may clear (a read lease's conflict, a fetch that failed) is
  // posted once more at once under a fresh key derived from it, and the
  // next attempt does the same after replaying the first key's failure.
  // A second pull is harmless: each one pins the head it moves from.
  const retryKey = `${key}:retry:${now()}`;
  const retryable = (receipt: {
    status: string;
    error?: { code?: string } | null;
  }) =>
    TERMINAL_UNSUCCESSFUL.has(receipt.status) &&
    !PULL_REFUSED_CODES.has(receipt.error?.code ?? '');
  try {
    let receipt;
    try {
      receipt = await post(key);
    } catch (error) {
      if (!readLeaseConflict(error)) throw error;
      receipt = await post(retryKey);
    }
    if (retryable(receipt)) receipt = await post(retryKey);
    if (receipt.status === 'SUCCEEDED') return { ok: true };
    if (!TERMINAL_UNSUCCESSFUL.has(receipt.status))
      return transient("The worktree's pull hasn't finished yet.");
    return retryable(receipt)
      ? transient(
          PULL_BUSY_CODES.has(receipt.error?.code ?? '')
            ? 'The worktree is busy with another Git action.'
            : "The worktree's pull didn't finish.",
        )
      : refused(
          "The run's cloud worktree can't fast-forward to the pushed head: it has commits the branch on GitHub doesn't.",
        );
  } catch (error) {
    // A lease another action holds (a chat's turn, a status read) ends on
    // its own: the next attempt pulls again.
    return error instanceof CoreApiError &&
      error.code !== undefined &&
      PULL_BUSY_CODES.has(error.code)
      ? transient('The worktree is busy with another Git action.')
      : cloudRunCoreOutcome(error);
  }
}
