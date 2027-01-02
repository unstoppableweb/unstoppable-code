import { readFileSync, statSync } from 'node:fs';
import {
  noteSpawnEnvironmentFailure,
  noteSpawnEnvironmentSuccess,
  registerSecretsEnvInjector,
} from '../pipelines/config-paths';
import { getGitHubPatFilePath, getLegacyGitHubPatFilePath } from './paths';
import { getSecretStoragePolicy } from './secure-storage-policy';
import {
  classifySpawnEnvironmentFailure,
  SpawnEnvironmentReadError,
} from './spawn-environment-failure';
import { isMissingFileError } from './fs-utils';
import { loadStoredPat } from './github-auth';
import { initializeSpawnEnvironmentFailureReporting } from '../observability/spawn-environment-failure-reporter';

let cached: Record<string, string> | null = null;
let cachedMtimeMs: number | null = null;
let cachedBackend: string | null = null;
let cachedRequiresDecryption = false;
let nextMtimeCheckAt = 0;
const MTIME_RECHECK_INTERVAL_MS = 1_000;

function currentMtime(): number | null {
  try {
    return statSync(getGitHubPatFilePath()).mtimeMs;
  } catch (error) {
    if (!isMissingFileError(error)) {
      return null;
    }
    try {
      return statSync(getLegacyGitHubPatFilePath()).mtimeMs;
    } catch {
      return null;
    }
  }
}

function loadPatSync(): string | null {
  let encrypted: Buffer;
  try {
    encrypted = readFileSync(getGitHubPatFilePath());
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
    try {
      encrypted = readFileSync(getLegacyGitHubPatFilePath());
    } catch (legacyError) {
      if (isMissingFileError(legacyError)) return null;
      throw legacyError;
    }
  }
  return getSecretStoragePolicy({ forSpawn: true }).decrypt(encrypted).trim();
}

function readGitHubPatSecretsCached(): Record<string, string> {
  const policy = getSecretStoragePolicy({ forSpawn: true });
  if (cached !== null && cachedRequiresDecryption) {
    policy.assertCanRead();
    if (policy.getStatus().backend !== cachedBackend) {
      invalidateGitHubPatEnvCache();
    }
  }
  const now = Date.now();
  if (cached === null || now >= nextMtimeCheckAt) {
    const mtime = currentMtime();
    if (cached === null || mtime !== cachedMtimeMs) {
      const pat = loadPatSync();
      cached = pat ? { GH_TOKEN: pat } : {};
      cachedRequiresDecryption = pat !== null;
      cachedBackend = cachedRequiresDecryption
        ? policy.getStatus().backend
        : null;
      cachedMtimeMs = mtime;
    }
    nextMtimeCheckAt = now + MTIME_RECHECK_INTERVAL_MS;
  }
  return cached ?? {};
}

function readGitHubPatSecretsStrict(): Record<string, string> {
  let secrets: Record<string, string>;
  try {
    secrets = readGitHubPatSecretsCached();
  } catch (error) {
    invalidateGitHubPatEnvCache();
    const code = classifySpawnEnvironmentFailure(error);
    noteSpawnEnvironmentFailure('github-pat', code);
    throw new SpawnEnvironmentReadError('github-pat', code);
  }
  noteSpawnEnvironmentSuccess('github-pat');
  return secrets;
}

function getGitHubPatSecretsForInjection(): Record<string, string> {
  try {
    return readGitHubPatSecretsStrict();
  } catch {
    return {};
  }
}

export function readGitHubPatForExecution(): string | null {
  return readGitHubPatSecretsStrict().GH_TOKEN ?? null;
}

export function invalidateGitHubPatEnvCache(): void {
  cached = null;
  cachedMtimeMs = null;
  cachedBackend = null;
  cachedRequiresDecryption = false;
  nextMtimeCheckAt = 0;
}

let initialized = false;

export function initializeGitHubPatEnvRuntime(): void {
  if (initialized) return;
  initialized = true;
  initializeSpawnEnvironmentFailureReporting();
  registerSecretsEnvInjector(getGitHubPatSecretsForInjection);
  void loadStoredPat()
    .then(() => {
      invalidateGitHubPatEnvCache();
    })
    .catch(() => undefined);
}
