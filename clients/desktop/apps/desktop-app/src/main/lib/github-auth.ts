import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { getGitHubPatFilePath, getLegacyGitHubPatFilePath } from './paths';
import type {
  GitHubCliStatus,
  StoredSecretReadResult,
} from '@canopy/desktop-shared/types';
import { GITHUB_CLI_ENVIRONMENT_VARIABLES } from '@canopy/protocol/canopy-core';
import {
  parseGitHubCliStatusOutput,
  type GitHubCliHostEntry,
  type GitHubCliObservation,
} from '@canopy/core-runtime/node/github/github-cli-status';
import { type GitHubCredentialDescription } from '@canopy/core-runtime/node/github/request-handle';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
} from './secure-storage-policy';
import { migrateSecureStorageFile } from './secure-storage-migration';
import { isMissingFileError } from './fs-utils';
import { createAppError } from '@canopy/protocol/app-errors';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { reportSecureStorageFailure } from '../observability/secure-storage-failure-reporter';
import {
  getBundledGhBinaryPath,
  getEnhancedEnv,
} from '../pipelines/config-paths';

const execFileAsync = promisify(execFile);

const TOKEN_TTL_MS = 5 * 60 * 1000;

export type GitHubTokenSource = 'pat' | 'gh-cli' | 'none';

let cachedToken: string | null = null;
let cachedSource: GitHubTokenSource = 'none';
let cachedAt = 0;
let cachedBackend: string | null = null;
let lastResolutionHadToken = false;
let credentialGeneration = 0;

export function hasResolvedGitHubCredential(): boolean {
  return lastResolutionHadToken;
}

function noteResolution(generation: number, token: string): void {
  if (generation === credentialGeneration) {
    lastResolutionHadToken = token !== '';
  }
}

type StoredTokenRead = StoredSecretReadResult<string>;

export async function readStoredPatWithStatus(): Promise<StoredTokenRead> {
  const result = await readStoredPatUnreported();
  if (result.status === 'storage-error') {
    reportSecureStorageFailure('github-pat', result.failure);
  } else if (result.status === 'error') {
    reportMainAppError(
      createAppError('external.service_unavailable', {
        source: 'secure-storage.github-pat.read.unreadable',
      }),
    );
  }
  return result;
}

async function readStoredPatUnreported(): Promise<StoredTokenRead> {
  const policy = getSecretStoragePolicy();
  try {
    const migration = await migrateSecureStorageFile<string>({
      currentPath: getGitHubPatFilePath(),
      decode: (raw) => policy.decrypt(raw),
    });
    switch (migration.status) {
      case 'current':
        return { status: 'ok', value: migration.value };
      case 'storage-error':
        return {
          status: 'storage-error',
          failure: migration.secureStorageFailure,
        };
      case 'current-error':
        return { status: 'error', error: migration.error };
      case 'absent':
        try {
          return {
            status: 'ok',
            value: policy.decrypt(await readFile(getLegacyGitHubPatFilePath())),
          };
        } catch (error) {
          if (isMissingFileError(error)) return { status: 'ok', value: null };
          throw error;
        }
    }
  } catch (error) {
    const failure = getSecureStorageFailure(error);
    return failure
      ? { status: 'storage-error', failure }
      : { status: 'error', error };
  }
}

function backendIdentity(): string {
  return JSON.stringify([
    hostOperatingSystem(),
    getSecretStoragePolicy().getStatus().backend,
  ]);
}

export async function loadStoredPat(): Promise<string> {
  const result = await readStoredPatWithStatus();
  return result.status === 'ok' ? (result.value ?? '') : '';
}

export async function loadGhCliToken(): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      getBundledGhBinaryPath(),
      ['auth', 'token'],
      {
        timeout: 10_000,
        env: getEnhancedEnv({
          includeCanopySecrets: false,
          environment: false,
        }),
        windowsHide: process.platform === 'win32',
      },
    );
    return stdout.trim();
  } catch {
    return '';
  }
}

export async function resolveGitHubToken(): Promise<string> {
  const { token } = await resolveGitHubTokenWithSource();
  return token;
}

type StoredCredentialState = GitHubCredentialDescription['storedCredential'];

function storedCredentialState(stored: StoredTokenRead): StoredCredentialState {
  if (stored.status === 'storage-error') return 'storage-unavailable';
  if (stored.status === 'error') return 'unreadable';
  return stored.value ? 'present' : 'absent';
}

async function resolveGitHubCredential(): Promise<{
  token: string;
  source: GitHubTokenSource;
  storedCredential: StoredCredentialState;
}> {
  if (cachedToken && Date.now() - cachedAt < TOKEN_TTL_MS) {
    if (cachedSource === 'gh-cli')
      return {
        token: cachedToken,
        source: cachedSource,
        storedCredential: 'absent',
      };
    try {
      getSecretStoragePolicy().assertCanRead();
      if (cachedBackend === backendIdentity())
        return {
          token: cachedToken,
          source: cachedSource,
          storedCredential: 'present',
        };
    } catch (error) {
      const failure = getSecureStorageFailure(error);
      if (failure) reportSecureStorageFailure('github-pat', failure);
      const token = await loadGhCliToken();
      return {
        token,
        source: token ? 'gh-cli' : 'none',
        storedCredential: 'storage-unavailable',
      };
    }
  }

  const stored = await readStoredPatWithStatus();
  let token = stored.status === 'ok' ? (stored.value ?? '') : '';
  let source: GitHubTokenSource = token ? 'pat' : 'none';

  if (!token) {
    token = await loadGhCliToken();
    if (token) {
      source = 'gh-cli';
    }
  }

  if (token && stored.status === 'ok') {
    cachedToken = token;
    cachedSource = source;
    cachedAt = Date.now();
    cachedBackend = backendIdentity();
  } else if (stored.status === 'ok' && !token) {
    invalidateTokenCache();
  }

  return { token, source, storedCredential: storedCredentialState(stored) };
}

export async function resolveGitHubTokenWithSource(): Promise<{
  token: string;
  source: GitHubTokenSource;
}> {
  const generation = credentialGeneration;
  const { token, source } = await resolveGitHubCredential();
  noteResolution(generation, token);
  return { token, source };
}

export async function describeGitHubCredential(): Promise<GitHubCredentialDescription> {
  const generation = credentialGeneration;
  const { token, source, storedCredential } = await resolveGitHubCredential();
  noteResolution(generation, token);
  return { tokenSource: source, storedCredential };
}

export function invalidateTokenCache(): void {
  credentialGeneration += 1;
  lastResolutionHadToken = false;
  cachedToken = null;
  cachedSource = 'none';
  cachedAt = 0;
  cachedBackend = null;
}

const GH_ENV_TOKEN_SOURCES: ReadonlySet<string> = new Set(
  GITHUB_CLI_ENVIRONMENT_VARIABLES,
);

export async function observeGitHubCli(
  signal?: AbortSignal,
): Promise<GitHubCliObservation> {
  let stdout: string;
  signal?.throwIfAborted();
  try {
    const result = await execFileAsync(
      getBundledGhBinaryPath(),
      ['auth', 'status', '--json', 'hosts'],
      {
        timeout: 10_000,
        env: getEnhancedEnv({
          includeCanopySecrets: false,
          environment: false,
        }),
        windowsHide: hostOperatingSystem() === 'win32',
        ...(signal ? { signal } : {}),
      },
    );
    stdout = result.stdout;
  } catch (err: unknown) {
    signal?.throwIfAborted();
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT')
      return { kind: 'not-installed' };
    return { kind: 'failed' };
  }
  return parseGitHubCliStatusOutput(stdout);
}

function unauthenticatedGitHubCliStatus(error: string): GitHubCliStatus {
  return {
    authenticated: false,
    username: null,
    error,
    tokenSource: null,
    envOverride: false,
    envOverrideName: null,
    hasCredentialStoreLogin: false,
  };
}

function summarizeGhHostEntries(
  entries: readonly GitHubCliHostEntry[],
): GitHubCliStatus {
  const active = entries.find((entry) => entry.active) ?? null;
  const tokenSource = active?.tokenSource ?? null;
  const envOverride =
    tokenSource !== null && GH_ENV_TOKEN_SOURCES.has(tokenSource);
  const hasCredentialStoreLogin = entries.some(
    (entry) => !GH_ENV_TOKEN_SOURCES.has(entry.tokenSource),
  );

  if (!active) {
    return {
      ...unauthenticatedGitHubCliStatus('GitHub CLI is not authenticated.'),
      hasCredentialStoreLogin,
    };
  }

  return {
    authenticated: true,
    username: active.login || null,
    error: null,
    tokenSource,
    envOverride,
    envOverrideName: envOverride ? tokenSource : null,
    hasCredentialStoreLogin,
  };
}

export function legacyGitHubCliStatus(
  observation: GitHubCliObservation,
): GitHubCliStatus {
  switch (observation.kind) {
    case 'not-installed':
      return unauthenticatedGitHubCliStatus(
        'GitHub CLI (gh) is not installed.',
      );
    case 'unparseable-output':
      return unauthenticatedGitHubCliStatus(
        'Unable to parse GitHub CLI status output.',
      );
    case 'failed':
      return unauthenticatedGitHubCliStatus('GitHub CLI is not authenticated.');
    case 'hosts':
      return observation.entries.length === 0
        ? unauthenticatedGitHubCliStatus('GitHub CLI is not authenticated.')
        : summarizeGhHostEntries(observation.entries);
  }
}

export async function checkGitHubCliStatus(): Promise<GitHubCliStatus> {
  return legacyGitHubCliStatus(await observeGitHubCli());
}
