import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  getBundledClaudeBinaryPath,
  getEnhancedEnv,
} from '../pipelines/config-paths';

const execFileAsync = promisify(execFile);

export interface ClaudeAuthInfo {
  authenticated: boolean;
  email: string | null;
  accountLabel: string | null;
  detail: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  value: Record<string, unknown>,
  key: string,
): string | null {
  const field = value[key];
  return typeof field === 'string' && field.trim().length > 0
    ? field.trim()
    : null;
}

function readBoolean(
  value: Record<string, unknown>,
  key: string,
): boolean | null {
  const field = value[key];
  return typeof field === 'boolean' ? field : null;
}

function buildClaudeAuthDetail(
  payload: Record<string, unknown>,
): string | null {
  const method = readString(payload, 'authMethod');
  const subscription = readString(payload, 'subscriptionType');
  if (method && subscription) {
    return `${method} (${subscription})`;
  }
  return method ?? subscription;
}

export async function readClaudeAuthInfo(
  timeoutMs = 10_000,
): Promise<ClaudeAuthInfo> {
  const { stdout } = await execFileAsync(
    getBundledClaudeBinaryPath(),
    ['auth', 'status', '--json'],
    {
      timeout: timeoutMs,
      env: getEnhancedEnv(),
      windowsHide: process.platform === 'win32',
    },
  );
  const payload: unknown = JSON.parse(stdout);
  if (!isRecord(payload)) {
    throw new Error('Invalid Claude auth status response.');
  }

  const authenticated = readBoolean(payload, 'loggedIn') === true;
  const email = readString(payload, 'email');
  return {
    authenticated,
    email,
    accountLabel: email ?? readString(payload, 'orgName'),
    detail: buildClaudeAuthDetail(payload),
  };
}
