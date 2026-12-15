import {
  getCodeGraphBaseVariantDir,
  type CodeGraphBaseIdentity,
  type CodeGraphSeedSource,
} from '@canopy/code-graph/base-graph';
import {
  copyPublishedCodeGraphBaseForSeed,
  drainCodeGraphBaseSeedCopies,
  readAcceptedCodeGraphBase,
  registerCodeGraphBasePinHooks,
} from '@canopy/code-graph/host/base-seed';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import { getRepoShadowDir } from './repo-shadow';

// A repo-shadow pin drains main's seed copies and reads the accepted bases
// through these (CAN-4738).
registerCodeGraphBasePinHooks({
  drainSeedCopies: drainCodeGraphBaseSeedCopies,
  readAccepted: readAcceptedCodeGraphBase,
});

const variantLocks = new Map<string, Promise<unknown>>();

function withCodeGraphBaseVariantLock<T>(
  variantDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = variantLocks.get(variantDir) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  variantLocks.set(variantDir, settled);
  void settled.finally(() => {
    if (variantLocks.get(variantDir) === settled) {
      variantLocks.delete(variantDir);
    }
  });
  return run;
}

export interface CodeGraphBaseVariantLease {
  variantDir: string;
  identity: CodeGraphBaseIdentity;
  destinationRootPath: string;
}

/**
 * Holds every immutable-base variant needed by one seed operation while a
 * caller consumes it. The caller may hand these fully resolved descriptors to
 * a utility process; keeping the main-process locks held until that process
 * responds prevents base retirement from removing a generation mid-copy.
 *
 * No SQLite database is opened here. Validation and copying are deliberately
 * left to the utility process so leasing a large base cannot block Electron's
 * main event loop.
 */
export async function withCodeGraphBaseVariantLeases<T>(
  inputs: readonly {
    canonicalRepoPath: string;
    repoId: string;
    customLanguagesFingerprint: string;
    destinationRootPath: string;
  }[],
  fn: (leases: readonly CodeGraphBaseVariantLease[]) => Promise<T>,
): Promise<T> {
  const leases = await Promise.all(
    inputs.map(async (input): Promise<CodeGraphBaseVariantLease> => {
      const canonicalRepoRoot = await resolveWorkspaceReferenceRepoPath(
        input.canonicalRepoPath,
      );
      const identity: CodeGraphBaseIdentity = {
        repoId: input.repoId,
        canonicalRepoRoot,
        customLanguagesFingerprint: input.customLanguagesFingerprint,
      };
      return {
        variantDir: codeGraphBaseVariantDir(canonicalRepoRoot, identity),
        identity,
        destinationRootPath: input.destinationRootPath,
      };
    }),
  );
  const ordered = Array.from(
    new Map(leases.map((lease) => [lease.variantDir, lease])).values(),
  ).sort((left, right) => left.variantDir.localeCompare(right.variantDir));

  const acquire = (index: number): Promise<T> => {
    const lease = ordered[index];
    if (lease === undefined) {
      return fn(leases);
    }
    return withCodeGraphBaseVariantLock(lease.variantDir, () =>
      acquire(index + 1),
    );
  };

  return acquire(0);
}

export function codeGraphBaseVariantDir(
  canonicalRepoRoot: string,
  identity: Pick<
    CodeGraphBaseIdentity,
    'repoId' | 'customLanguagesFingerprint'
  >,
): string {
  return getCodeGraphBaseVariantDir(
    getRepoShadowDir(canonicalRepoRoot),
    identity,
  );
}

/**
 * Copies one immutable generation while holding only its short variant lock.
 * Main reads just the manifest; the build worker validates the copied source
 * before fusing it (`seedCodeGraphDatabase`).
 */
export async function copyCompatibleCodeGraphBaseForSeed(input: {
  canonicalRepoPath: string;
  repoId: string;
  customLanguagesFingerprint: string;
  destinationRootPath: string;
  seedStagingDir: string;
}): Promise<CodeGraphSeedSource | null> {
  const canonicalRepoRoot = await resolveWorkspaceReferenceRepoPath(
    input.canonicalRepoPath,
  );
  const shadowDir = getRepoShadowDir(canonicalRepoRoot);
  const identity = { ...input, canonicalRepoRoot };
  const variantDir = codeGraphBaseVariantDir(canonicalRepoRoot, identity);
  return withCodeGraphBaseVariantLock(variantDir, async () => {
    return copyPublishedCodeGraphBaseForSeed({
      shadowDir,
      identity,
      destinationRootPath: input.destinationRootPath,
      seedStagingDir: input.seedStagingDir,
    });
  });
}
