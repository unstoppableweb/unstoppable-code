import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveBuildStoragePaths } from '../secure-data-dir';
import { observeStoragePathSync } from '../storage-path-observation';

export async function safeRealpath(candidate: string): Promise<string> {
  try {
    return await realpath(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

type StorageBrand = Parameters<typeof resolveBuildStoragePaths>[0]['brand'];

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
  readonly dataRoots: readonly string[];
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
    roots.add(path.resolve(candidate));
  }
  return Array.from(roots);
}
