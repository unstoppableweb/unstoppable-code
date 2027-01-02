import { observeStoragePathSync } from '@canopy/core-runtime/node/storage-path-observation';
import type * as buildStorageStartup from '@canopy/core-platform/build-storage-startup';
import * as os from 'node:os';
import * as path from 'node:path';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { types } from 'node:util';
import {
  resolveSecureDataDir,
  resolveBuildStoragePaths,
  type BuildStoragePaths,
} from '@canopy/core-runtime/node/secure-data-dir';
import { BRAND } from '@canopy/brand/current';
import {
  compiledBuildIdentity,
  dataDirectoryOverride,
} from '@canopy/core-runtime/node/build-identity';
import type {
  BrandBuildIdentity,
  CanopyRuntimeMode,
  CanopySecureStorageMode,
  ResolvedCanopyDataDir,
  ResolvedCanopySecureDataDir,
} from '@canopy/protocol/brand';
import {
  registerCanopyDataRootResolver,
  registerCanopySecureRootResolver,
} from './node/lib/canopy-data-root-registration';

const buildIdentity = compiledBuildIdentity(BRAND.id);

type BuildStorageStartup = Pick<
  typeof buildStorageStartup,
  'assertHostBuildStorageStartup' | 'assertOwnedStorageDirectory'
>;

function isBuildStorageStartup(value: unknown): value is BuildStorageStartup {
  return (
    typeof value === 'object' &&
    value !== null &&
    'assertHostBuildStorageStartup' in value &&
    typeof value.assertHostBuildStorageStartup === 'function' &&
    'assertOwnedStorageDirectory' in value &&
    typeof value.assertOwnedStorageDirectory === 'function'
  );
}

function loadBuildStorageStartup(): BuildStorageStartup {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Admission must stay synchronous and lazy for source consumers.
  const startup: unknown = require('@canopy/core-platform/build-storage-startup');
  if (!isBuildStorageStartup(startup))
    throw new Error('Build storage startup adapter is unavailable.');
  return startup;
}

function canonicalStoragePath(value: string): string {
  return observeStoragePathSync(value).canonicalPath;
}

export function getCanopyBuildIdentity(): BrandBuildIdentity {
  return buildIdentity;
}

export function getCanopyBuildStoragePaths(): BuildStoragePaths {
  return resolveBuildStoragePaths({
    home: canonicalStoragePath(os.homedir()),
    brand: BRAND,
    identity: getCanopyBuildIdentity(),
  });
}

export function getCanopyRuntimeMode(): CanopyRuntimeMode {
  const build = getCanopyBuildIdentity().build;
  return build === 'stable' || build === 'internal' ? 'prod' : build;
}

export function getCanopySecureStorageMode(): CanopySecureStorageMode {
  const build = getCanopyBuildIdentity().build;
  return build === 'stable' ? 'prod' : build;
}

let resolvedDataDir: ResolvedCanopyDataDir | null = null;
let resolvedDataDirCacheKey: string | null = null;
let resolvedSecureDataDir: ResolvedCanopySecureDataDir | null = null;
let resolvedSecureDataDirCacheKey: string | null = null;

export function getBrandDataDirCandidates(): string[] {
  return [getCanopyBuildStoragePaths().dataRoot];
}

export function getPrimaryBrandDataDir(): string {
  return getCanopyBuildStoragePaths().dataRoot;
}

export function getBrandSecureDataDir(): string {
  return getCanopyBuildStoragePaths().secureDataRoot;
}

export const DATA_DIR_ADOPTION_MARKER_FILENAME = 'data-dir-adopted.json';

export const DATA_DIR_AUTO_PROVISIONED_WORKSPACE_ID = 'cowork-default';
const DATA_DIR_AUTO_PROVISIONED_ORG_WORKSPACE_ID_PATTERN =
  /^cowork-org-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isAutoProvisionedWorkspaceId(id: string): boolean {
  return (
    id === DATA_DIR_AUTO_PROVISIONED_WORKSPACE_ID ||
    DATA_DIR_AUTO_PROVISIONED_ORG_WORKSPACE_ID_PATTERN.test(id)
  );
}

export function hasCanopyInstallData(
  candidate: string,
  options: { throwOnReadError?: boolean } = {},
): boolean {
  const throwOnReadError = options.throwOnReadError === true;
  const markerPath = path.join(candidate, DATA_DIR_ADOPTION_MARKER_FILENAME);
  if (throwOnReadError) {
    try {
      statSync(markerPath);
      return true;
    } catch (error) {
      handleInstallDataReadError(error, throwOnReadError);
    }
  } else if (existsSync(markerPath)) {
    return true;
  }

  if (appManagedWorkspacesHaveContent(candidate, throwOnReadError)) {
    return true;
  }

  try {
    const raw = readFileSync(
      path.join(candidate, 'workspaces', 'index.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return false;
    }
    const workspaces: unknown =
      'workspaces' in parsed ? parsed.workspaces : undefined;
    if (!Array.isArray(workspaces)) {
      return false;
    }
    return workspaces.some((entry: unknown) => {
      if (typeof entry !== 'object' || entry === null) {
        return false;
      }
      const id: unknown = 'id' in entry ? entry.id : undefined;
      if (typeof id !== 'string') {
        return false;
      }
      if (!isAutoProvisionedWorkspaceId(id)) {
        return true;
      }
      return autoProvisionedWorkspaceHasContent(
        candidate,
        id,
        throwOnReadError,
      );
    });
  } catch (error) {
    handleInstallDataReadError(error, throwOnReadError);
    return false;
  }
}

function handleInstallDataReadError(
  error: unknown,
  throwOnReadError: boolean,
): void {
  if (!throwOnReadError) return;
  if (
    types.isNativeError(error) &&
    'code' in error &&
    error.code === 'ENOENT'
  ) {
    return;
  }
  throw types.isNativeError(error)
    ? error
    : new Error('Cannot read install data');
}

function appManagedWorkspacesHaveContent(
  candidate: string,
  throwOnReadError: boolean,
): boolean {
  try {
    return readdirSync(path.join(candidate, 'app-workspaces')).length > 0;
  } catch (error) {
    handleInstallDataReadError(error, throwOnReadError);
    return false;
  }
}

function autoProvisionedWorkspaceHasContent(
  candidate: string,
  workspaceId: string,
  throwOnReadError: boolean,
): boolean {
  const workspaceDir = path.join(candidate, 'workspaces', workspaceId);
  for (const contentDir of ['chats', 'chat-history']) {
    try {
      if (readdirSync(path.join(workspaceDir, contentDir)).length > 0) {
        return true;
      }
    } catch (error) {
      handleInstallDataReadError(error, throwOnReadError);
    }
  }
  return false;
}

export function getResolvedCanopyDataDir(
  mode: CanopyRuntimeMode = getCanopyRuntimeMode(),
): ResolvedCanopyDataDir {
  const override = dataDirectoryOverride(process.env, 'CANOPY_DATA_DIR');
  const secureOverride = dataDirectoryOverride(
    process.env,
    'CANOPY_SECURE_DATA_DIR',
  );
  const cacheKey = `${mode}:${override ?? ''}:${secureOverride ?? ''}`;
  if (resolvedDataDir && resolvedDataDirCacheKey === cacheKey) {
    return resolvedDataDir;
  }

  if (!override && !secureOverride)
    loadBuildStorageStartup().assertHostBuildStorageStartup({
      home: canonicalStoragePath(os.homedir()),
      identity: getCanopyBuildIdentity(),
    });

  if (override) {
    const allCandidates = getBrandDataDirCandidates();
    resolvedDataDirCacheKey = cacheKey;
    resolvedDataDir = {
      path: path.resolve(override),
      source: 'override',
      allCandidates,
    };
    return resolvedDataDir;
  }

  const allCandidates = getBrandDataDirCandidates();
  const primary = allCandidates[0];
  const { assertOwnedStorageDirectory } = loadBuildStorageStartup();
  const observation = assertOwnedStorageDirectory(primary);
  assertOwnedStorageDirectory(path.join(primary, 'secure-storage'));
  resolvedDataDirCacheKey = cacheKey;
  resolvedDataDir = {
    path: primary,
    source: observation.kind !== 'missing' ? 'primary' : 'fresh',
    allCandidates,
  };
  return resolvedDataDir;
}

export function resetResolvedCanopyDataDirCache(): void {
  resolvedDataDir = null;
  resolvedDataDirCacheKey = null;
  resolvedSecureDataDir = null;
  resolvedSecureDataDirCacheKey = null;
}

export const resetResolvedCanopyDataDirForTests =
  resetResolvedCanopyDataDirCache;

export function getCanopyDataDir(): string {
  return getResolvedCanopyDataDir().path;
}

registerCanopyDataRootResolver(getCanopyDataDir);
registerCanopySecureRootResolver(getCanopySecureDataDir);

function getLegacyEnvironmentConfigDataDir(): string {
  return getResolvedCanopyDataDir().path;
}

export function getResolvedCanopySecureDataDir(
  mode: CanopySecureStorageMode = getCanopySecureStorageMode(),
): ResolvedCanopySecureDataDir {
  const secureOverride = dataDirectoryOverride(
    process.env,
    'CANOPY_SECURE_DATA_DIR',
  );
  const dataOverride = dataDirectoryOverride(process.env, 'CANOPY_DATA_DIR');
  const cacheKey = `${mode}:${secureOverride ?? ''}:${dataOverride ?? ''}`;
  if (resolvedSecureDataDir && resolvedSecureDataDirCacheKey === cacheKey) {
    return resolvedSecureDataDir;
  }

  resolvedSecureDataDir = resolveSecureDataDir({
    dataRoot: getCanopyDataDir(),
    environment: process.env,
  });
  resolvedSecureDataDirCacheKey = cacheKey;
  return resolvedSecureDataDir;
}

export function getInternalLegacySharedSecureDataDir(): string | null {
  return null;
}

export function getCanopySecureDataDir(): string {
  return getResolvedCanopySecureDataDir().path;
}

export function getCanopyCacheDir(): string {
  return path.join(getCanopyDataDir(), '.cache');
}

export function getAiGatewayModelCatalogCacheFilePath(): string {
  return path.join(getCanopyCacheDir(), 'model-catalog', 'ai-gateway-v1.json');
}

export function getUserEnvironmentFilePath(): string {
  return path.join(getCanopyDataDir(), 'user-environment.json');
}

export function getLegacyEnvironmentConfigFilePath(): string {
  return path.join(getLegacyEnvironmentConfigDataDir(), 'environments.json');
}

export function getEnvironmentConfigFilePath(): string {
  return path.join(getCanopySecureDataDir(), 'environments.json');
}

export function getInternalLegacySharedEnvironmentConfigFilePath():
  | string
  | null {
  const legacyDir = getInternalLegacySharedSecureDataDir();
  return legacyDir ? path.join(legacyDir, 'environments.json') : null;
}
