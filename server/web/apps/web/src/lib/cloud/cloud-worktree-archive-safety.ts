// ---------------------------------------------------------------------------
// The archive-safety adapters (REG-3022): Core's archive fence in
// production, and the refusing adapter an absent port resolves to.
//
// Archiving a worktree checkpoints, tears down and stops its sandbox, in that
// order. The checkpoint is only trustworthy if nothing else can write to the
// sandbox generation between the first read and the stop: no open terminal,
// detached process, generic command or participating Core operation. Core's
// `EXCLUSIVE` lease fences only the last of those (docs/sandbox-git.md,
// "Concurrency boundary"), a web database lease cannot fence a VM at all, and
// diff statistics, even hashed, do not establish content equality.
//
// `createCoreArchiveSafety` takes Core's archive fence instead
// (`POST .../sandboxes/:id/archive-fence`). Core stops admitting writers and
// stops the sandbox, which ends every PTY, detached and session-leader
// process with the provider session (`DRAINING`, then `HELD` once stopped).
// Only a call carrying the fence id may wake it again, on a new generation,
// so the archive job re-samples, checkpoints and tears down as that owner:
//
// - `acquire` answers `held` once Core holds the fence, `pending` while it
//   drains, and `blocked` (isolation unavailable) when Core has no fence
//   route (an older Core, or an unknown sandbox: 404) or another fence holds
//   the sandbox. Web can therefore ship before Core and fails closed. The
//   fence id is derived from the sandbox, attempt and lifecycle revision, so
//   a crashed job's replay takes the same fence again.
// - `verifyHeld` is true only while Core reports the fence `HELD` on the
//   generation the job pinned.
// - `release` drops the fence; one that is no longer held is released.
//
// This is web orchestration against Core's contract. Whether the fence
// really drains every writer on the live provider is the external Gate 1 in
// docs/planning/2026-10-08-reg-3022-cloud-worktrees/acceptance-evidence.md;
// until it is MET, worktree creation stays disabled in production.
// ---------------------------------------------------------------------------

import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import { prisma } from '@/lib/prisma';
import type {
  ArchiveSafetyResult,
  CloudWorktreeArchiveSafetyPort,
} from './cloud-worktree-archive-safety-contract';

/**
 * Why the fence was refused, for the archive block's message. It promises no
 * retry: the refusal is not transient, and the choices offered with the block
 * (not this text) say what the person can do next. It is true at the moment
 * the block is shown: the archive job (C2) raised its fence first, so agent
 * work in progress was interrupted, but nothing was checkpointed and the
 * worktree's environment was neither torn down nor stopped.
 */
export const CLOUD_WORKTREE_ARCHIVE_ISOLATION_UNAVAILABLE_MESSAGE =
  "Couldn't safely pause this worktree to save its changes, so nothing was saved. Any agent work in progress was stopped, but the worktree is still running.";

const ISOLATION_UNAVAILABLE: ArchiveSafetyResult = {
  kind: 'blocked',
  code: 'cloud-worktree-archive-isolation-unavailable',
  message: CLOUD_WORKTREE_ARCHIVE_ISOLATION_UNAVAILABLE_MESSAGE,
};

/** The default adapter: refuses every acquire and holds no fence. */
export function createRefusingArchiveSafety(): CloudWorktreeArchiveSafetyPort {
  return {
    acquire(): Promise<ArchiveSafetyResult> {
      // A fresh object per call so a caller cannot mutate a shared refusal.
      return Promise.resolve({ ...ISOLATION_UNAVAILABLE });
    },
    verifyHeld(): Promise<boolean> {
      return Promise.resolve(false);
    },
    release(): Promise<void> {
      return Promise.resolve();
    },
  };
}

/**
 * The port the archive job uses for a service's dependencies: the injected one
 * when present, otherwise the refusing adapter. An absent port is therefore
 * blocked, never allowed.
 */
export function resolveArchiveSafety(
  port: CloudWorktreeArchiveSafetyPort | undefined,
): CloudWorktreeArchiveSafetyPort {
  return port ?? createRefusingArchiveSafety();
}

/** Reads the Core account of the worktree whose sandbox this is, or null. */
export type ReadSandboxCoreAccount = (
  sandboxId: string,
) => Promise<string | null>;

/** The worktree's Core account, found by its sandbox. */
export async function readSandboxCoreAccount(
  sandboxId: string,
): Promise<string | null> {
  const row = await prisma.cloudWorktree.findFirst({
    where: { coreSandboxId: sandboxId },
    select: {
      cloudWorkspace: {
        select: { account: { select: { coreContextAccountId: true } } },
      },
    },
  });
  const accountId = row?.cloudWorkspace.account.coreContextAccountId ?? '';
  return accountId === '' ? null : accountId;
}

/** Core waits this long between drain polls when it names no time. */
const DRAIN_POLL_MS = 1_000;

/** The fence of one archive attempt; a replay of the attempt takes it again. */
export function coreArchiveFenceId(input: {
  readonly sandboxId: string;
  readonly archiveAttempt: number;
  readonly lifecycleRevision: number;
}): string {
  return `cloud-worktree-archive:${input.sandboxId}:${String(input.archiveAttempt)}:${String(input.lifecycleRevision)}`;
}

/** A Core refusal (never a contract violation) by status or code. */
function isCoreRefusal(error: unknown, status: number, code: string): boolean {
  return (
    error instanceof CoreApiError &&
    error.code !== CORE_CONTRACT_VIOLATION &&
    (error.status === status || error.code === code)
  );
}

/** The production port: Core's archive fence. */
export function createCoreArchiveSafety(
  core: Pick<
    CoreFacade,
    | 'acquireSandboxArchiveFence'
    | 'getSandboxArchiveFence'
    | 'releaseSandboxArchiveFence'
  >,
  readCoreAccount: ReadSandboxCoreAccount = readSandboxCoreAccount,
): CloudWorktreeArchiveSafetyPort {
  async function release(input: {
    readonly sandboxId: string;
    readonly fenceId: string;
  }): Promise<void> {
    const accountId = await readCoreAccount(input.sandboxId);
    if (accountId === null) return;
    try {
      await core.releaseSandboxArchiveFence(
        accountId,
        input.sandboxId,
        input.fenceId,
      );
    } catch (error) {
      // Ours is not held: the sandbox is gone, or another fence holds it.
      if (isCoreRefusal(error, 404, 'ARCHIVE_FENCE_NOT_HELD')) return;
      throw error;
    }
  }

  return {
    drainsSandbox: true,
    async acquire(input): Promise<ArchiveSafetyResult> {
      const { sandboxId } = input;
      const accountId = await readCoreAccount(sandboxId);
      if (accountId === null) return { ...ISOLATION_UNAVAILABLE };
      const fenceId = coreArchiveFenceId(input);
      let fence;
      try {
        fence = await core.acquireSandboxArchiveFence(
          accountId,
          sandboxId,
          fenceId,
        );
      } catch (error) {
        // No fence route (an older Core), another fence holds the sandbox, or
        // this attempt's fence was already released (a late acquire after a
        // cancel or finish: Core refuses it so no orphan fence is created).
        if (
          isCoreRefusal(error, 404, 'ARCHIVE_FENCE_HELD') ||
          isCoreRefusal(error, 404, 'ARCHIVE_FENCE_RELEASED')
        ) {
          return { ...ISOLATION_UNAVAILABLE };
        }
        throw error;
      }
      if (fence.state === 'DRAINING') {
        return {
          kind: 'pending',
          sandboxId,
          fenceId,
          retryAfterMs: fence.retryAfterMs ?? DRAIN_POLL_MS,
        };
      }
      const providerSessionId =
        fence.providerSessionId ?? fence.drainedProviderSessionId;
      if (providerSessionId === null) {
        // Nothing to pin: release what was taken and fail closed.
        await release({ sandboxId, fenceId });
        return { ...ISOLATION_UNAVAILABLE };
      }
      return {
        kind: 'held',
        sandboxId,
        providerSessionId,
        fenceId,
        // Core refuses an LFS-filtered tree at checkpoint
        // (`GIT_CHECKPOINT_LFS_UNSUPPORTED`), so no saved checkpoint omits
        // LFS objects.
        lfs: 'absent',
      };
    },
    async verifyHeld({ sandboxId, providerSessionId, fenceId }) {
      const accountId = await readCoreAccount(sandboxId);
      if (accountId === null) return false;
      try {
        const fence = await core.getSandboxArchiveFence(
          accountId,
          sandboxId,
          fenceId,
        );
        return (
          fence.state === 'HELD' &&
          fence.providerSessionId === providerSessionId
        );
      } catch (error) {
        if (isCoreRefusal(error, 404, 'ARCHIVE_FENCE_NOT_HELD')) return false;
        throw error;
      }
    },
    release,
  };
}
