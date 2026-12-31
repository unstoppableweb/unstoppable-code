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

function refused(message: string): CloudRunActionOutcome {
  return { ok: false, error: 'refused', message, shown: true };
}

function transient(message: string): CloudRunActionOutcome {
  return { ok: false, error: 'transient', message };
}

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
  readonly mount: string | null;
  readonly repositories: readonly string[];
  readonly rootRepoId: string | null;
}

export interface HostCheckout {
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly dirty: boolean;
}

interface HostProject {
  readonly userId: number;
  readonly runnable: boolean;
  readonly sandboxId: string | null;
  readonly ownerOrganization: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  readonly chatSessionId: string | null;
}

export interface CloudRunHostSandboxSource {
  worktree(placed: Placed): Promise<HostWorktree | null>;
  project(placed: Placed): Promise<HostProject | null>;
  spendRefusal(
    userId: number,
    ownerOrganization: HostWorktree['ownerOrganization'],
  ): Promise<string | null>;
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
  checkout(
    accountId: string,
    worktree: HostWorktree,
  ): Promise<HostCheckout | null>;
  pull(
    accountId: string,
    worktree: HostWorktree,
    expected: { readonly branch: string; readonly headSha: string },
    key: string,
  ): Promise<CloudRunActionOutcome>;
}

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

  async function wakeThrough(accountId: string, sessionId: string) {
    await deps.core.listSessionFiles(accountId, sessionId, {
      path: '.',
      depth: 0,
      wake: true,
    });
  }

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
    if (after === null)
      return transient("The run's worktree checkout can't be read yet.");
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
  mark(worktreeId: number, claimId: string, at: Date): Promise<boolean>;
  settle(worktreeId: number, claimId: string): Promise<unknown>;
}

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

type CloudRunPullCore = Pick<CoreFacade, 'postSessionGitPull'>;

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

const PULL_BUSY_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_LEASE_CONFLICT',
  'SANDBOX_COMMAND_TERMINATION_PENDING',
  'SANDBOX_GITHUB_AUTH_CONFLICT',
  'WORKSPACE_VM_BUSY',
]);

const TERMINAL_UNSUCCESSFUL: ReadonlySet<string> = new Set([
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
]);

const PULL_REFUSED_CODES: ReadonlySet<string> = new Set([
  'GIT_PULL_NOT_FAST_FORWARD',
  'GIT_HEAD_MISMATCH',
  'GIT_BRANCH_MISMATCH',
  'GIT_HEAD_DETACHED',
  'GIT_UPSTREAM_GONE',
  'GIT_NO_UPSTREAM',
]);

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
    return error instanceof CoreApiError &&
      error.code !== undefined &&
      PULL_BUSY_CODES.has(error.code)
      ? transient('The worktree is busy with another Git action.')
      : cloudRunCoreOutcome(error);
  }
}
