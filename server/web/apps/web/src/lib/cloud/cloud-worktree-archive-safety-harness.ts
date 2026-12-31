import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import {
  CLOUD_WORKTREE_ARCHIVE_ISOLATION_UNAVAILABLE_MESSAGE,
  createRefusingArchiveSafety,
  readSandboxCoreAccount,
} from './cloud-worktree-archive-safety';
import type {
  ArchiveSafetyResult,
  CloudWorktreeArchiveSafetyPort,
} from './cloud-worktree-archive-safety-contract';

function harnessValue(): string | undefined {
  return process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1'
    ? process.env.CANOPY_PORTAL_E2E_CLOUD_WORKTREE_ARCHIVE_SAFETY
    : undefined;
}

export function isArchiveSafetyHarnessOptedIn(): boolean {
  return harnessValue() === 'held';
}

export type ReadSandboxGeneration = (
  sandboxId: string,
) => Promise<string | null>;

const FENCE_PREFIX = 'e2e-harness-fence';

function fenceIdFor(
  sandboxId: string,
  generation: string,
  archiveAttempt: number,
): string {
  return `${FENCE_PREFIX}:${sandboxId}:${generation}:${String(archiveAttempt)}`;
}

export function createHarnessArchiveSafety(
  readGeneration: ReadSandboxGeneration,
): CloudWorktreeArchiveSafetyPort {
  return {
    async acquire({ sandboxId, archiveAttempt }): Promise<ArchiveSafetyResult> {
      const generation = await readGeneration(sandboxId);
      if (generation === null) {
        return {
          kind: 'blocked',
          code: 'cloud-worktree-archive-isolation-unavailable',
          message: CLOUD_WORKTREE_ARCHIVE_ISOLATION_UNAVAILABLE_MESSAGE,
        };
      }
      return {
        kind: 'held',
        sandboxId,
        providerSessionId: generation,
        fenceId: fenceIdFor(sandboxId, generation, archiveAttempt),
        lfs: 'absent',
      };
    },
    async verifyHeld({ sandboxId, providerSessionId, fenceId }) {
      const issuedFor = `${FENCE_PREFIX}:${sandboxId}:${providerSessionId}:`;
      if (!fenceId.startsWith(issuedFor)) return false;
      return (await readGeneration(sandboxId)) === providerSessionId;
    },
    release(): Promise<void> {
      return Promise.resolve();
    },
  };
}

async function readCoreSandboxGeneration(
  sandboxId: string,
): Promise<string | null> {
  const accountId = await readSandboxCoreAccount(sandboxId);
  if (accountId === null) return null;
  const sandbox = await getCoreFacade().getSandbox(accountId, sandboxId);
  return sandbox.providerSessionId;
}

export function harnessArchiveSafety():
  | CloudWorktreeArchiveSafetyPort
  | undefined {
  const value = harnessValue();
  if (value === 'held') {
    return createHarnessArchiveSafety(readCoreSandboxGeneration);
  }
  return value === 'refused' ? createRefusingArchiveSafety() : undefined;
}
