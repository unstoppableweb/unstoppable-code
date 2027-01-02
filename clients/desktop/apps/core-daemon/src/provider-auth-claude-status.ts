import { claudeChildHome } from '@canopy/core-platform/claude-place';
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { UserEnvironmentPort } from '@canopy/core-platform/user-environment';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  buildClaudeAuthStatusFromPayload,
  claudeCodeCredentialsKeychainService,
  hasUserSuppliedClaudeCredentialInEnv,
  isMissingClaudeExecutableError,
  parseClaudeOauthPlanMetadataJson,
  readClaudeCredentialManagerLogin,
  readConfirmedClaudeLogoutStdout,
  resolveClaudePlanType,
  type ClaudeOauthPlanMetadata,
  type CoreProviderAuthClaudeStatusPort,
} from '@canopy/core-runtime/node/agent/provider-auth';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';
import type { CoreProviderAuthStatus } from '@canopy/protocol/canopy-core';
import {
  ClaudeWorkerLaunchBinaryError,
  resolveDaemonClaudeBinaryPath,
} from './claude-worker-launch-env';

declare const __CANOPY_E2E__: boolean | undefined;

const AUTH_PROBE_TIMEOUT_MS = 20_000;
const AUTH_PROBE_RETRY_BACKOFF_MS = 250;
const CREDENTIAL_STORE_TIMEOUT_MS = 10_000;
const USER_ENVIRONMENT_READY_WAIT_MS = 1_500;

export interface DaemonClaudeExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

interface DaemonClaudeExecOptions {
  readonly timeout: number;
  readonly env: NodeJS.ProcessEnv;
  readonly windowsHide: boolean;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
}

export type DaemonClaudeExecFile = (
  file: string,
  args: readonly string[],
  options: DaemonClaudeExecOptions,
) => Promise<DaemonClaudeExecResult>;

export interface DaemonClaudeAuthStatusPort extends CoreProviderAuthClaudeStatusPort {
  probe(run?: {
    readonly signal?: AbortSignal;
  }): Promise<CoreProviderAuthStatus>;
}

export interface DaemonClaudeSignIn {
  readonly status: CoreProviderAuthStatus;
  readonly organization: string | null;
}

export interface DaemonClaudeSignInPort {
  probeSignIn(run?: {
    readonly signal?: AbortSignal;
  }): Promise<DaemonClaudeSignIn>;
}

export interface DaemonClaudeLoginProbePort {
  probeLogin(run?: {
    readonly signal?: AbortSignal;
  }): Promise<CoreProviderAuthStatus>;
}

export interface DaemonClaudeAuthStatusOptions {
  readonly os: PlatformOperatingSystem;
  readonly brandEnvPrefixes: readonly string[];
  readonly userEnvironment?: Pick<UserEnvironmentPort, 'snapshot'> &
    Partial<Pick<UserEnvironmentPort, 'ready'>>;
  readonly userEnvironmentInjector?: Pick<
    UserEnvironmentInjectorPort,
    'prime' | 'inject'
  >;
  readonly baseEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly resolveClaudeBinary?: (
    environment: Readonly<Record<string, string | undefined>>,
  ) => Promise<string>;
  readonly execFile?: DaemonClaudeExecFile;
  readonly readFileUtf8?: (filePath: string) => Promise<string>;
  readonly probeTimeoutMs?: number;
  readonly retryBackoffMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function claudeOrganizationOf(payload: Record<string, unknown>): string | null {
  for (const key of ['orgId', 'orgName']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim() !== '')
      return `${key}:${value.trim()}`;
  }
  return null;
}

export function execClaudeTool(
  file: string,
  args: readonly string[],
  options: DaemonClaudeExecOptions,
): Promise<DaemonClaudeExecResult> {
  return new Promise((resolve, reject) => {
    const kill = (): void => {
      child.kill('SIGKILL');
    };
    const child = execFile(
      file,
      [...args],
      {
        timeout: options.timeout,
        killSignal: 'SIGKILL',
        env: options.env,
        ...(options.cwd !== undefined && { cwd: options.cwd }),
        encoding: 'utf8',
        windowsHide: options.windowsHide,
      },
      (error, stdout, stderr) => {
        process.off('exit', kill);
        options.signal?.removeEventListener('abort', kill);
        if (error) {
          const enriched: Error & { stdout?: string; stderr?: string } = error;
          if (typeof stdout === 'string') enriched.stdout = stdout;
          if (typeof stderr === 'string') enriched.stderr = stderr;
          reject(enriched);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    process.once('exit', kill);
    if (options.signal?.aborted) kill();
    else options.signal?.addEventListener('abort', kill, { once: true });
  });
}

export function missingExecutableError(message: string): Error {
  const error: Error & { code?: string } = new Error(message);
  error.code = 'ENOENT';
  return error;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function resolveCleanProbeEnvironment(
  options: Pick<
    DaemonClaudeAuthStatusOptions,
    'os' | 'userEnvironment' | 'baseEnvironment'
  >,
): Promise<NodeJS.ProcessEnv> {
  const source = options.baseEnvironment ?? process.env;
  const base: NodeJS.ProcessEnv = {};
  for (const key of [
    'HOME',
    'USER',
    'PATH',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TMPDIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_RUNTIME_DIR',
    'CLAUDE_CONFIG_DIR',
    'SystemRoot',
    'USERPROFILE',
    'USERNAME',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ComSpec',
    'PATHEXT',
  ]) {
    const value = source[key] ?? source[key.toUpperCase()];
    if (value !== undefined) base[key] = value;
  }
  const userEnvironment = options.userEnvironment;
  if (!userEnvironment) return base;
  let snapshot = userEnvironment.snapshot();
  if (
    snapshot.status.state === 'pending' &&
    typeof userEnvironment.ready === 'function'
  ) {
    try {
      snapshot = await userEnvironment.ready(USER_ENVIRONMENT_READY_WAIT_MS);
    } catch {
      snapshot = userEnvironment.snapshot();
    }
  }
  if (snapshot.path.length > 0) {
    const separator = options.os === 'win32' ? ';' : ':';
    const joined = snapshot.path.join(separator);
    base.PATH = joined;
  }
  return base;
}

export function currentOsUsername(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (env.USER?.trim()) {
    return env.USER.trim();
  }
  try {
    const username = userInfo().username.trim();
    return username.length > 0 ? username : null;
  } catch {
    return null;
  }
}

function getClaudeCredentialsFilePath(
  env: Readonly<Record<string, string | undefined>>,
  os: PlatformOperatingSystem,
): string {
  const configuredDirectory = env.CLAUDE_CONFIG_DIR?.trim();
  const credentialsDirectory =
    configuredDirectory ||
    join(claudeChildHome(env, os === 'win32') ?? homedir(), '.claude');
  return join(credentialsDirectory, '.credentials.json');
}

export async function readWindowsClaudeLogin(
  exec: DaemonClaudeExecFile,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<string | null> {
  return readClaudeCredentialManagerLogin({
    home,
    env,
    run: async (file, args) => {
      const { stdout } = await exec(file, args, {
        timeout: CREDENTIAL_STORE_TIMEOUT_MS,
        env,
        windowsHide: true,
      });
      return stdout;
    },
  });
}

export const MAC_SECURITY_COMMAND = '/usr/bin/security';

export async function readMacKeychainSecret(
  exec: DaemonClaudeExecFile,
  env: NodeJS.ProcessEnv,
  account: string,
  service: string,
): Promise<string> {
  const { stdout } = await exec(
    MAC_SECURITY_COMMAND,
    ['find-generic-password', '-a', account, '-s', service, '-w'],
    { timeout: CREDENTIAL_STORE_TIMEOUT_MS, env, windowsHide: false },
  );
  return stdout;
}

async function readClaudeOauthPlanMetadata(options: {
  readonly os: PlatformOperatingSystem;
  readonly env: NodeJS.ProcessEnv;
  readonly exec: DaemonClaudeExecFile;
  readonly readFileUtf8: (filePath: string) => Promise<string>;
}): Promise<ClaudeOauthPlanMetadata | null> {
  const { os, env, exec, readFileUtf8 } = options;
  const readFromFile = async (): Promise<ClaudeOauthPlanMetadata | null> => {
    try {
      const raw = await readFileUtf8(getClaudeCredentialsFilePath(env, os));
      return parseClaudeOauthPlanMetadataJson(raw);
    } catch {
      return null;
    }
  };

  if (os === 'linux') {
    return readFromFile();
  }

  if (os === 'win32') {
    try {
      const saved = await readWindowsClaudeLogin(
        exec,
        env,
        claudeChildHome(env, true) ?? homedir(),
      );
      return saved === null
        ? await readFromFile()
        : parseClaudeOauthPlanMetadataJson(saved);
    } catch {
      return null;
    }
  }

  if (os === 'darwin') {
    const username = currentOsUsername(env);
    if (username) {
      try {
        const secret = await readMacKeychainSecret(
          exec,
          env,
          username,
          claudeCodeCredentialsKeychainService(env),
        );
        const metadata = parseClaudeOauthPlanMetadataJson(secret);
        if (metadata !== null) return metadata;
      } catch {}
    }
    return readFromFile();
  }

  return null;
}

async function enrichClaudePlanTypeWithTier(
  status: CoreProviderAuthStatus,
  options: {
    readonly os: PlatformOperatingSystem;
    readonly env: NodeJS.ProcessEnv;
    readonly exec: DaemonClaudeExecFile;
    readonly readFileUtf8: (filePath: string) => Promise<string>;
  },
): Promise<CoreProviderAuthStatus> {
  if (!status.authenticated) return status;
  const subscriptionType = status.planType?.trim().toLowerCase() ?? '';
  if (subscriptionType !== 'team' && !subscriptionType.startsWith('max')) {
    return status;
  }
  try {
    const metadata = await readClaudeOauthPlanMetadata(options);
    const rateLimitTier = metadata?.rateLimitTier;
    return {
      ...status,
      planType:
        resolveClaudePlanType(subscriptionType, rateLimitTier ?? null) ??
        status.planType,
    };
  } catch {
    return status;
  }
}

export async function readMockAuthInE2e(
  endpoint: 'claude/auth' | 'codex/account',
): Promise<Record<string, unknown>> {
  if (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__) {
    const rawBase = process.env.CANOPY_MOCK_LLM_BASE_URL?.trim();
    const origin = rawBase ? rawBase.replace(/\/+$/, '') : null;
    if (!origin) {
      throw new Error(
        'E2E provider auth probe requires CANOPY_MOCK_LLM_BASE_URL.',
      );
    }
    const url = new URL(origin);
    if (
      url.protocol !== 'http:' ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username ||
      url.password
    ) {
      throw new Error('E2E provider auth requires the loopback mock server.');
    }
    const apiKey = process.env.CANOPY_MOCK_API_KEY ?? 'mock';
    const response = await fetch(`${url.origin}/__mock/${endpoint}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(AUTH_PROBE_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });
    if (!response.ok) {
      throw new Error(
        `Mock control plane /__mock/${endpoint} responded ${response.status}`,
      );
    }
    const payload: unknown = JSON.parse(await response.text());
    if (!isRecord(payload)) {
      throw new Error(
        `Mock control plane /__mock/${endpoint} returned a non-record payload.`,
      );
    }
    return payload;
  }
  throw new Error('E2E mock probe is unavailable outside E2E builds.');
}

export function createDaemonClaudeAuthStatusPort(
  options: DaemonClaudeAuthStatusOptions,
): DaemonClaudeAuthStatusPort &
  DaemonClaudeSignInPort &
  DaemonClaudeLoginProbePort {
  const exec = options.execFile ?? execClaudeTool;
  const probeTimeoutMs = options.probeTimeoutMs ?? AUTH_PROBE_TIMEOUT_MS;
  const readFileUtf8 =
    options.readFileUtf8 ??
    ((filePath: string): Promise<string> => readFile(filePath, 'utf8'));
  const retryBackoffMs = options.retryBackoffMs ?? AUTH_PROBE_RETRY_BACKOFF_MS;
  const sleep = options.sleep ?? defaultSleep;
  const brand = {
    envCandidates: (suffix: string): readonly string[] =>
      options.brandEnvPrefixes.map((prefix) => `${prefix}_${suffix}`),
  };

  const resolveBinary = async (
    env: Readonly<Record<string, string | undefined>>,
  ): Promise<string> => {
    if (options.resolveClaudeBinary) {
      return options.resolveClaudeBinary(env);
    }
    try {
      return await resolveDaemonClaudeBinaryPath({
        os: options.os,
        brand,
        environment: { ...(options.baseEnvironment ?? process.env), ...env },
      });
    } catch (error) {
      if (
        error instanceof ClaudeWorkerLaunchBinaryError &&
        error.code === 'binary_missing'
      ) {
        throw missingExecutableError(error.message);
      }
      throw error;
    }
  };

  const readSignIn = async (
    signal: AbortSignal | undefined,
    withPlanTier: boolean,
  ): Promise<DaemonClaudeSignIn> => {
    if (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__) {
      const mocked = await readMockAuthInE2e('claude/auth');
      return {
        status: buildClaudeAuthStatusFromPayload(mocked),
        organization: claudeOrganizationOf(mocked),
      };
    }
    const probeEnv = await resolveCleanProbeEnvironment(options);
    const executable = await resolveBinary(probeEnv);
    const home =
      (options.os === 'win32' ? probeEnv.USERPROFILE : probeEnv.HOME)?.trim() ||
      homedir();
    const hasHome = await stat(home).then(
      (entry) => entry.isDirectory(),
      (error: unknown) => {
        if (isRecord(error) && error.code === 'ENOENT') return false;
        throw error;
      },
    );
    const runOnce = async (): Promise<DaemonClaudeExecResult> => {
      signal?.throwIfAborted();
      return exec(executable, ['auth', 'status', '--json'], {
        timeout: probeTimeoutMs,
        env: probeEnv,
        windowsHide: options.os === 'win32',
        ...(hasHome && { cwd: home }),
        ...(signal && { signal }),
      });
    };

    let stdout: string;
    try {
      ({ stdout } = await runOnce());
    } catch (error: unknown) {
      const confirmedLogout = readConfirmedClaudeLogoutStdout(error);
      if (confirmedLogout !== null) {
        stdout = confirmedLogout;
      } else if (signal?.aborted || isMissingClaudeExecutableError(error)) {
        throw error;
      } else {
        await sleep(retryBackoffMs);
        try {
          ({ stdout } = await runOnce());
        } catch (retryError: unknown) {
          const retryLogout = readConfirmedClaudeLogoutStdout(retryError);
          if (retryLogout !== null) {
            stdout = retryLogout;
          } else {
            throw retryError;
          }
        }
      }
    }

    const payload: unknown = JSON.parse(stdout);
    if (!isRecord(payload)) {
      throw new Error('Invalid Claude auth status response.');
    }

    const status = buildClaudeAuthStatusFromPayload(payload);
    return {
      status: withPlanTier
        ? await enrichClaudePlanTypeWithTier(status, {
            os: options.os,
            env: probeEnv,
            exec,
            readFileUtf8,
          })
        : status,
      organization: claudeOrganizationOf(payload),
    };
  };

  return {
    probeSignIn: (run) => readSignIn(run?.signal, true),
    probe: async (run) => (await readSignIn(run?.signal, true)).status,
    probeLogin: async (run) => (await readSignIn(run?.signal, false)).status,

    async hasUserSuppliedCredential(signal?: AbortSignal): Promise<boolean> {
      try {
        const baseEnv = options.baseEnvironment ?? process.env;
        if (!options.userEnvironmentInjector) {
          return hasUserSuppliedClaudeCredentialInEnv(baseEnv);
        }
        await options.userEnvironmentInjector.prime(signal);
        const injected = options.userEnvironmentInjector.inject({
          runtime: 'agent',
        });
        return hasUserSuppliedClaudeCredentialInEnv({
          ...baseEnv,
          ...injected,
        });
      } catch {
        return false;
      }
    },
  };
}
