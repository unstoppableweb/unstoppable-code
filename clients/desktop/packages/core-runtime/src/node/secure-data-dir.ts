import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type {
  BrandBuildIdentity,
  BrandCore,
  ProductBuild,
  CanopyRuntimeMode,
  CanopySecureStorageMode,
  ResolvedCanopySecureDataDir,
} from '@canopy/protocol/brand';

import { observeStoragePathSync } from './storage-path-observation';

import { dataDirectoryOverride } from './build-identity';
import { BuildStorageStartupRefused } from './build-storage-startup';

export type BrandSecureDirectoryNames = Readonly<
  Record<CanopySecureStorageMode, string>
>;

export function secureStorageMode(
  releaseFlavor: string | undefined,
  runtimeMode: CanopyRuntimeMode,
): CanopySecureStorageMode {
  return releaseFlavor === 'internal' || releaseFlavor === 'rc'
    ? releaseFlavor
    : runtimeMode;
}

export function brandSecureDataDir(
  home: string,
  names: BrandSecureDirectoryNames,
  mode: CanopySecureStorageMode,
): string {
  return join(home, names[mode]);
}

export interface BuildStoragePaths {
  readonly dataRoot: string;
  readonly secureDataRoot: string;
}

export function resolveBuildStoragePaths(options: {
  readonly home: string;
  readonly brand: Pick<BrandCore, 'id' | 'storage'>;
  readonly identity: BrandBuildIdentity;
}): BuildStoragePaths {
  const { home, brand, identity } = options;
  if (identity.brandId !== brand.id)
    throw new Error('Build storage brand mismatch.');
  const names: Readonly<Record<ProductBuild, string>> = brand.storage
    .buildDataDirNames ?? {
    stable: brand.storage.dataDirNames.prod[0],
    internal: `${brand.storage.dataDirNames.prod[0]}-internal`,
    rc: brand.storage.dataDirNames.rc[0],
    dev: brand.storage.dataDirNames.dev[0],
  };
  const canonicalHome = observeStoragePathSync(home).canonicalPath;
  const dataRoot = join(canonicalHome, names[identity.build]);
  return { dataRoot, secureDataRoot: join(dataRoot, 'secure-storage') };
}

export function historicalSecureDataDir(
  home: string,
  names: BrandSecureDirectoryNames,
  build: ProductBuild,
): string {
  return brandSecureDataDir(home, names, build === 'stable' ? 'prod' : build);
}

export function pinDataDirectoryOverrides(
  environment: Record<string, string | undefined>,
): void {
  for (const name of ['CANOPY_DATA_DIR', 'CANOPY_SECURE_DATA_DIR'] as const) {
    const override = dataDirectoryOverride(environment, name);
    if (!override) continue;
    try {
      environment[name] = observeStoragePathSync(
        resolve(override),
      ).canonicalPath;
    } catch {
      throw new BuildStorageStartupRefused(
        'data-folder-setting-unusable',
        `Couldn't open the folder set in ${name}. It may be a broken link, sit below a file, or be in a folder you can't open. Correct ${name} or unset it, then start again.`,
      );
    }
  }
}

export function resolveSecureDataDir(options: {
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}): ResolvedCanopySecureDataDir {
  const secureOverride = dataDirectoryOverride(
    options.environment,
    'CANOPY_SECURE_DATA_DIR',
  );
  const dataOverride = dataDirectoryOverride(
    options.environment,
    'CANOPY_DATA_DIR',
  );
  if (secureOverride)
    return { path: resolve(secureOverride), source: 'override' };
  const primary = join(
    resolve(dataOverride ?? options.dataRoot),
    'secure-storage',
  );
  return {
    path: primary,
    source: dataOverride
      ? 'override'
      : existsSync(primary)
        ? 'primary'
        : 'fresh',
  };
}

export function resolveLegacyPatPaths(options: {
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}): readonly string[] {
  return resolveLegacyCredentialPaths({
    ...options,
    fileName: 'github-pat.enc',
  });
}

export function resolveLegacyDataRootFilePaths(options: {
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly fileName: string;
}): readonly string[] {
  if (basename(options.fileName) !== options.fileName)
    throw new TypeError('A legacy credential file name has no folder.');
  const dataRoot = resolve(
    dataDirectoryOverride(options.environment, 'CANOPY_DATA_DIR') ??
      options.dataRoot,
  );
  return [resolveSecureDataDir(options).path, dataRoot].map((directory) =>
    join(directory, options.fileName),
  );
}

export function resolveLegacyCredentialPaths(options: {
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly fileName: string;
}): readonly string[] {
  if (basename(options.fileName) !== options.fileName)
    throw new TypeError('A legacy credential file name has no folder.');
  const current = resolveSecureDataDir(options).path;
  const dataRoot = resolve(
    dataDirectoryOverride(options.environment, 'CANOPY_DATA_DIR') ??
      options.dataRoot,
  );
  return [current, join(dataRoot, 'secure')].map((directory) =>
    join(directory, options.fileName),
  );
}
