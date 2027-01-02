import { claudeChildHome } from '@canopy/core-platform/claude-place';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  claudeCodeCredentialsKeychainService,
  readClaudeCredentialManagerLogin,
} from '@canopy/core-runtime/node/agent/provider-auth';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { getMockApiKey, getMockLlmOrigin } from '../lib/e2e-mock-control-plane';
import { getEnhancedEnv } from '../pipelines/config-paths';

export interface ClaudeOauthPlanMetadata {
  subscriptionType?: string;
  rateLimitTier?: string;
}

export interface ClaudeOauthCredentials extends ClaudeOauthPlanMetadata {
  accessToken: string;
}

export type ClaudeOauthCredentialsReadFailureReason =
  | 'unsupported_platform'
  | 'username_unavailable'
  | 'credential_not_found'
  | 'credential_read_failed'
  | 'credential_parse_failed'
  | 'credential_expired';

export type ClaudeOauthCredentialsReadFailureSource =
  | 'credentials_file'
  | 'credential_store';

export type ClaudeOauthCredentialsReadResult =
  | {
      status: 'success';
      credentials: ClaudeOauthCredentials;
    }
  | {
      status: 'failure';
      reason: Exclude<
        ClaudeOauthCredentialsReadFailureReason,
        'credential_expired'
      >;
      source?: ClaudeOauthCredentialsReadFailureSource;
    }
  | {
      status: 'failure';
      reason: 'credential_expired';
      source?: ClaudeOauthCredentialsReadFailureSource;
      planMetadata: ClaudeOauthPlanMetadata;
    };

interface ExecFileOutput {
  stdout: string;
  stderr: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readStringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function safeJsonParse(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function runExecFile(
  file: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    timeout?: number;
  },
): Promise<ExecFileOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        ...options,
        encoding: 'utf8',
        windowsHide: process.platform === 'win32',
      },
      (error: Error | null, stdout: string, stderr: string): void => {
        if (error) {
          reject(error);
          return;
        }

        resolve({
          stdout,
          stderr,
        });
      },
    );
  });
}

function parseClaudeOauthCredentialsJson(
  raw: string,
  source: ClaudeOauthCredentialsReadFailureSource,
): ClaudeOauthCredentialsReadResult {
  const parsed = safeJsonParse(raw.trim());
  const oauthValue = parsed?.['claudeAiOauth'];
  const oauth = isRecord(oauthValue) ? oauthValue : null;
  const accessToken = oauth
    ? readStringField(oauth, 'accessToken')?.trim()
    : undefined;
  const expiresAt = oauth?.['expiresAt'];
  if (
    !oauth ||
    !accessToken ||
    (expiresAt !== undefined &&
      expiresAt !== null &&
      (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)))
  ) {
    return { status: 'failure', reason: 'credential_parse_failed', source };
  }
  const planMetadata: ClaudeOauthPlanMetadata = {
    subscriptionType: readStringField(oauth, 'subscriptionType'),
    rateLimitTier: readStringField(oauth, 'rateLimitTier'),
  };
  if (typeof expiresAt === 'number' && expiresAt <= Date.now()) {
    return {
      status: 'failure',
      reason: 'credential_expired',
      source,
      planMetadata,
    };
  }
  return {
    status: 'success',
    credentials: { accessToken, ...planMetadata },
  };
}

function currentOsUsername(): string | null {
  const environmentUsername =
    process.platform === 'win32' ? process.env.USERNAME : process.env.USER;
  if (environmentUsername?.trim()) {
    return environmentUsername.trim();
  }

  try {
    const username = userInfo().username.trim();
    return username.length > 0 ? username : null;
  } catch {
    return null;
  }
}

export function getClaudeCredentialsFilePath(): string {
  const configuredDirectory = process.env.CLAUDE_CONFIG_DIR?.trim();
  const credentialsDirectory =
    configuredDirectory || join(homedir(), '.claude');
  return join(credentialsDirectory, '.credentials.json');
}

function isFileNotFoundError(error: unknown): boolean {
  return isRecord(error) && error['code'] === 'ENOENT';
}

function withOauthTokenFallback(
  result: ClaudeOauthCredentialsReadResult,
  oauthToken: string | undefined,
): ClaudeOauthCredentialsReadResult {
  if (result.status === 'success' || !oauthToken) {
    return result;
  }
  return {
    status: 'success',
    credentials: {
      ...(result.reason === 'credential_expired' ? result.planMetadata : {}),
      accessToken: oauthToken,
    },
  };
}

async function readClaudeOauthCredentialsFile(): Promise<ClaudeOauthCredentialsReadResult> {
  try {
    const raw = await readFile(getClaudeCredentialsFilePath(), 'utf8');
    return parseClaudeOauthCredentialsJson(raw, 'credentials_file');
  } catch (error) {
    return {
      status: 'failure',
      reason: isFileNotFoundError(error)
        ? 'credential_not_found'
        : 'credential_read_failed',
      source: 'credentials_file',
    };
  }
}

async function readWindowsClaudeOauthCredentials(): Promise<ClaudeOauthCredentialsReadResult> {
  const env = getEnhancedEnv({ environment: false });
  let saved: string | null;
  try {
    saved = await readClaudeCredentialManagerLogin({
      home: claudeChildHome(env, true) ?? homedir(),
      env,
      run: async (file, args) =>
        (await runExecFile(file, [...args], { timeout: 10_000, env })).stdout,
    });
  } catch {
    return {
      status: 'failure',
      reason: 'credential_read_failed',
      source: 'credential_store',
    };
  }
  if (saved !== null) {
    return parseClaudeOauthCredentialsJson(saved, 'credential_store');
  }
  const result = await readClaudeOauthCredentialsFile();
  return result.status === 'failure' && result.reason === 'credential_not_found'
    ? { ...result, source: 'credential_store' }
    : result;
}

export async function readClaudeOauthCredentialsResult(): Promise<ClaudeOauthCredentialsReadResult> {
  if (__CANOPY_E2E__) {
    if (getMockLlmOrigin()) {
      return {
        status: 'success',
        credentials: { accessToken: getMockApiKey() },
      };
    }
  }

  const oauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || undefined;

  const platform = hostOperatingSystem();
  if (platform === 'linux') {
    if (oauthToken) {
      return { status: 'success', credentials: { accessToken: oauthToken } };
    }
    return readClaudeOauthCredentialsFile();
  }

  if (platform === 'win32') {
    return withOauthTokenFallback(
      await readWindowsClaudeOauthCredentials(),
      oauthToken,
    );
  }

  if (platform !== 'darwin') {
    return withOauthTokenFallback(
      { status: 'failure', reason: 'unsupported_platform' },
      oauthToken,
    );
  }

  const username = currentOsUsername();
  if (!username) {
    return withOauthTokenFallback(
      {
        status: 'failure',
        reason: 'username_unavailable',
        source: 'credential_store',
      },
      oauthToken,
    );
  }

  let keychainResult: ClaudeOauthCredentialsReadResult;
  try {
    const env = getEnhancedEnv({ environment: false });
    const { stdout } = await runExecFile(
      'security',
      [
        'find-generic-password',
        '-a',
        username,
        '-s',
        claudeCodeCredentialsKeychainService(env),
        '-w',
      ],
      { timeout: 10_000, env },
    );
    keychainResult = parseClaudeOauthCredentialsJson(
      stdout,
      'credential_store',
    );
  } catch {
    keychainResult = {
      status: 'failure',
      reason: 'credential_read_failed',
      source: 'credential_store',
    };
  }
  if (keychainResult.status === 'failure') {
    const fileResult = await readClaudeOauthCredentialsFile();
    if (fileResult.status === 'success') {
      keychainResult = fileResult;
    }
  }
  return withOauthTokenFallback(keychainResult, oauthToken);
}

export async function readClaudeOauthPlanMetadata(): Promise<ClaudeOauthPlanMetadata | null> {
  const result = await readClaudeOauthCredentialsResult();
  const metadata =
    result.status === 'success'
      ? result.credentials
      : result.reason === 'credential_expired'
        ? result.planMetadata
        : null;
  return metadata === null
    ? null
    : {
        subscriptionType: metadata.subscriptionType,
        rateLimitTier: metadata.rateLimitTier,
      };
}
