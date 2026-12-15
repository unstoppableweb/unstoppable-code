import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveBuildStoragePaths } from '../secure-data-dir';
import { observeStoragePathSync } from '../storage-path-observation';

/**
 * The directories whose contents are never a person's own projects: Canopy's
 * data roots and the OS temp roots. One definition serves the discovery scan
 * and the presence probe, so the invite never fires for evidence a scan would
 * then drop.
 */

export async function safeRealpath(candidate: string): Promise<string> {
  try {
    return await realpath(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

type StorageBrand = Parameters<typeof resolveBuildStoragePaths>[0]['brand'];

/**
 * Every data root a brand owns under `home`, as execution-engine's
 * `getBrandOwnedDataDirRoots` names them for the running brand: each build's
 * root, every listed data directory name and the historical internal peers.
 * Discovery exclusions only, never routing candidates.
 */
export function brandOwnedDataRoots(
  home: string,
  brand: StorageBrand,
): string[] {
  const canonicalHome = observeStoragePathSync(home).canonicalPath;
  const builds = ['stable', 'internal', 'rc', 'dev'] as const;
  return Array.from(
    new Set([
      ...builds.map(
        (build) =>
          resolveBuildStoragePaths({
            home: canonicalHome,
            brand,
            identity: { brandId: brand.id, build },
          }).dataRoot,
      ),
      ...Object.values(brand.storage.dataDirNames)
        .flat()
        .map((name) => path.join(canonicalHome, name)),
      ...brand.storage.dataDirNames.prod.map((name) =>
        path.join(canonicalHome, `${name}-internal`),
      ),
    ]),
  );
}

export interface ExcludedRootOptions {
  /** The app's own data roots: the running one, its secure root and the brand's. */
  readonly dataRoots: readonly string[];
  /**
   * Temporary directories never hold real projects, only tool and test
   * scratch. Only the UI-automation harness lifts this, through an explicit
   * E2E-build opt-in its host resolves.
   */
  readonly excludeTemporaryRoots: boolean;
}

export async function collectExcludedRoots(
  options: ExcludedRootOptions,
): Promise<string[]> {
  const roots = new Set<string>();
  const candidates = [...options.dataRoots];
  if (options.excludeTemporaryRoots) {
    candidates.push(tmpdir(), '/tmp', '/private/tmp', '/private/var/folders');
  }
  for (const candidate of candidates) {
    roots.add(await safeRealpath(candidate));
    // Provider stores record paths as the app passed them, which may be the
    // unresolved spelling; the Claude adapter's slug rule needs both.
    roots.add(path.resolve(candidate));
  }
  return Array.from(roots);
}
