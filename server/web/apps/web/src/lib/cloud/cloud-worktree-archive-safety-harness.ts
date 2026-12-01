// ---------------------------------------------------------------------------
// HARNESS ONLY: a stand-in archive-safety fence for the hermetic cloud E2E
// stack (REG-3022 C9). It is never production behavior and never evidence.
//
// The production adapter (`cloud-worktree-archive-safety.ts`) takes Core's
// archive fence, which the hermetic stack's Core may not have; without it
// every archive blocks before its checkpoint and the checkpoint,
// teardown-after-checkpoint, restore-from-checkpoint and ref-purge paths
// could not be driven end to end. The cloud E2E specs that need them opt in
// to this port instead; it drains nothing and answers `held` for the sandbox's
// current provider generation and `verifyHeld` is true while that generation
// is unchanged. It fences nothing: it proves web orchestration against the
// real Core and stub, exactly as a fake port in a unit test does, and it can
// never satisfy the archive-isolation release gate recorded in
// docs/planning/2026-10-08-reg-3022-cloud-worktrees/acceptance-evidence.md.
//
// The opt-in is the same three-part seam the other harness gates use
// (`isCloudGitHarnessOptedIn`): outside a production build, with the harness
// marker `CANOPY_PORTAL_E2E=1`, and only for the exact value `held` of
// `CANOPY_PORTAL_E2E_CLOUD_WORKTREE_ARCHIVE_SAFETY`. The exact value
// `refused` instead takes the refusing adapter, so a spec that needs every
// archive to block does so whether or not the stack's Core has the fence
// route. `next build` compiles the `NODE_ENV` branch out, so a deployed
// server always gets Core's fence, whatever its environment says.
// ---------------------------------------------------------------------------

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

/** The harness value of a (non-production) E2E server, or undefined. */
function harnessValue(): string | undefined {
  return process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1'
    ? process.env.CANOPY_PORTAL_E2E_CLOUD_WORKTREE_ARCHIVE_SAFETY
    : undefined;
}

/** Whether this (non-production) server runs the harness's held stand-in. */
export function isArchiveSafetyHarnessOptedIn(): boolean {
  return harnessValue() === 'held';
}

/** Reads a worktree sandbox's current provider generation, or null. */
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

/**
 * The stand-in port: `held` for the generation `readGeneration` reports,
 * `blocked` (isolation unavailable) when there is none, and a fence that
 * holds while the generation is unchanged. Stateless, so any route or the
 * sweep can verify a fence another one took.
 */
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

/** The worktree's Core account, then Core's current provider generation. */
async function readCoreSandboxGeneration(
  sandboxId: string,
): Promise<string | null> {
  const accountId = await readSandboxCoreAccount(sandboxId);
  if (accountId === null) return null;
  const sandbox = await getCoreFacade().getSandbox(accountId, sandboxId);
  return sandbox.providerSessionId;
}

/**
 * The harness port when this server opted in (the held stand-in, or the
 * refusing adapter), otherwise `undefined` (the caller keeps Core's fence).
 */
export function harnessArchiveSafety():
  | CloudWorktreeArchiveSafetyPort
  | undefined {
  const value = harnessValue();
  if (value === 'held') {
    return createHarnessArchiveSafety(readCoreSandboxGeneration);
  }
  return value === 'refused' ? createRefusingArchiveSafety() : undefined;
}
