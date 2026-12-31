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

export const CLOUD_WORKTREE_ARCHIVE_ISOLATION_UNAVAILABLE_MESSAGE =
  "Couldn't safely pause this worktree to save its changes, so nothing was saved. Any agent work in progress was stopped, but the worktree is still running.";

const ISOLATION_UNAVAILABLE: ArchiveSafetyResult = {
  kind: 'blocked',
  code: 'cloud-worktree-archive-isolation-unavailable',
  message: CLOUD_WORKTREE_ARCHIVE_ISOLATION_UNAVAILABLE_MESSAGE,
};

export function createRefusingArchiveSafety(): CloudWorktreeArchiveSafetyPort {
  return {
    acquire(): Promise<ArchiveSafetyResult> {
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

export function resolveArchiveSafety(
  port: CloudWorktreeArchiveSafetyPort | undefined,
): CloudWorktreeArchiveSafetyPort {
  return port ?? createRefusingArchiveSafety();
}

export type ReadSandboxCoreAccount = (
  sandboxId: string,
) => Promise<string | null>;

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

const DRAIN_POLL_MS = 1_000;

export function coreArchiveFenceId(input: {
  readonly sandboxId: string;
  readonly archiveAttempt: number;
  readonly lifecycleRevision: number;
}): string {
  return `cloud-worktree-archive:${input.sandboxId}:${String(input.archiveAttempt)}:${String(input.lifecycleRevision)}`;
}

function isCoreRefusal(error: unknown, status: number, code: string): boolean {
  return (
    error instanceof CoreApiError &&
    error.code !== CORE_CONTRACT_VIOLATION &&
    (error.status === status || error.code === code)
  );
}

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
        await release({ sandboxId, fenceId });
        return { ...ISOLATION_UNAVAILABLE };
      }
      return {
        kind: 'held',
        sandboxId,
        providerSessionId,
        fenceId,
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
