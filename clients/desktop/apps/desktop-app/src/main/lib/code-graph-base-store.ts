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
