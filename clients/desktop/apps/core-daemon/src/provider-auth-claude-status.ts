import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join, win32 } from 'node:path';
import type { UserEnvironmentPort } from '@canopy/core-platform/user-environment';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  buildClaudeAuthStatusFromPayload,
  claudeCodeCredentialsKeychainService,
  claudeCodeWindowsCredentialTargetName,
  hasUserSuppliedClaudeCredentialInEnv,
  isMissingClaudeExecutableError,
  parseClaudeOauthPlanMetadataJson,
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

// ---------------------------------------------------------------------------
// Daemon-side Claude CLI native auth probe (CAN-9909).
//
// Runs the bundled `claude auth status --json` binary in a clean environment
// (login-shell/registry PATH, never Canopy Environments), enriches Max/Team
// sub-plan tiers from non-secret OAuth plan metadata without returning any
// token, and computes `userSuppliedCredential` from the daemon's own
// `user-environment-secrets` vault injector.
// ---------------------------------------------------------------------------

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
  /** Ends the process at once when it fires. */
  readonly signal?: AbortSignal;
}

export type DaemonClaudeExecFile = (
  file: string,
  args: readonly string[],
  options: DaemonClaudeExecOptions,
) => Promise<DaemonClaudeExecResult>;

/** The status port, whose run a caller with a time limit can also end. */
export interface DaemonClaudeAuthStatusPort extends CoreProviderAuthClaudeStatusPort {
  /** `signal` covers the whole run, a second try included. */
  probe(run?: {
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
  /** Tests only: how long one `claude auth status` may take. */
  readonly probeTimeoutMs?: number;
  readonly retryBackoffMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Runs one CLI process and leaves none behind: SIGKILL ends it at its time
 * limit, when its caller gives up, and when the daemon exits. A stuck CLI can
 * ignore SIGTERM, which is all that `execFile`'s own `signal` option sends.
 */
function defaultExecFile(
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

function missingExecutableError(message: string): Error {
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
  // The probe needs the user's native profile, never the daemon's secrets
  // or the managed agent routing environment.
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

function currentOsUsername(
  os: PlatformOperatingSystem,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const environmentUsername = os === 'win32' ? env.USERNAME : env.USER;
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

function getClaudeCredentialsFilePath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const configuredDirectory = env.CLAUDE_CONFIG_DIR?.trim();
  const credentialsDirectory =
    configuredDirectory || join(homedir(), '.claude');
  return join(credentialsDirectory, '.credentials.json');
}

function decodeWindowsCredentialBlob(base64: string): string[] {
  const blob = Buffer.from(base64.trim(), 'base64');
  if (blob.length === 0) return [];
  const stripTrailingNuls = (value: string): string =>
    value.replace(/\0+$/g, '');
  return [
    stripTrailingNuls(blob.toString('utf8')),
    stripTrailingNuls(blob.toString('utf16le')),
  ];
}

function buildWindowsCredentialReadCommand(targetName: string): string {
  const targetNameBase64 = Buffer.from(targetName, 'utf8').toString('base64');
  return `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class CanopyCredentialReader {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public UInt32 Flags;
    public UInt32 Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public UInt32 CredentialBlobSize;
    public IntPtr CredentialBlob;
    public UInt32 Persist;
    public UInt32 AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredRead(string target, UInt32 type, UInt32 reservedFlag, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr buffer);
}
'@
$targetName = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${targetNameBase64}'))
$credentialPtr = [IntPtr]::Zero
if (-not [CanopyCredentialReader]::CredRead($targetName, 1, 0, [ref]$credentialPtr)) {
  $errorCode = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  if ($errorCode -eq 1168) {
    exit 0
  }
  throw "CredRead failed with Windows error $errorCode"
}
try {
  $credential = [Runtime.InteropServices.Marshal]::PtrToStructure($credentialPtr, [type][CanopyCredentialReader+CREDENTIAL])
  if ($credential.CredentialBlobSize -eq 0) {
    exit 0
  }
  $bytes = New-Object byte[] $credential.CredentialBlobSize
  [Runtime.InteropServices.Marshal]::Copy($credential.CredentialBlob, $bytes, 0, $credential.CredentialBlobSize)
  [Convert]::ToBase64String($bytes)
} finally {
  [CanopyCredentialReader]::CredFree($credentialPtr)
}
`;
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
      const raw = await readFileUtf8(getClaudeCredentialsFilePath(env));
      return parseClaudeOauthPlanMetadataJson(raw);
    } catch {
      return null;
    }
  };

  if (os === 'linux') {
    return readFromFile();
  }

  if (os === 'win32') {
    const fromFile = await readFromFile();
    if (fromFile !== null) return fromFile;
    const username = currentOsUsername(os, env);
    if (!username) return null;
    const root = env.SystemRoot;
    if (!root || !/^[A-Za-z]:\\/.test(root)) return null;
    const command = buildWindowsCredentialReadCommand(
      claudeCodeWindowsCredentialTargetName(username),
    );
    const encodedCommand = Buffer.from(command, 'utf16le').toString('base64');
    try {
      const { stdout } = await exec(
        win32.join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand],
        {
          timeout: CREDENTIAL_STORE_TIMEOUT_MS,
          env,
          windowsHide: true,
        },
      );
      const encodedCredential = stdout.trim();
      if (!encodedCredential) return null;
      for (const candidate of decodeWindowsCredentialBlob(encodedCredential)) {
        const metadata = parseClaudeOauthPlanMetadataJson(candidate);
        if (metadata !== null) return metadata;
      }
      return null;
    } catch {
      return null;
    }
  }

  if (os === 'darwin') {
    const username = currentOsUsername(os, env);
    if (username) {
      try {
        const { stdout } = await exec(
          '/usr/bin/security',
          [
            'find-generic-password',
            '-a',
            username,
            '-s',
            claudeCodeCredentialsKeychainService(env),
            '-w',
          ],
          {
            timeout: CREDENTIAL_STORE_TIMEOUT_MS,
            env,
            windowsHide: false,
          },
        );
        const metadata = parseClaudeOauthPlanMetadataJson(stdout);
        if (metadata !== null) return metadata;
      } catch {
        // Fall through to `.credentials.json` when Keychain has no entry.
      }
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
): DaemonClaudeAuthStatusPort {
  const exec = options.execFile ?? defaultExecFile;
  const probeTimeoutMs = options.probeTimeoutMs ?? AUTH_PROBE_TIMEOUT_MS;
  const readFileUtf8 =
    options.readFileUtf8 ??
    ((filePath: string): Promise<string> => readFile(filePath, 'utf8'));
  const retryBackoffMs = options.retryBackoffMs ?? AUTH_PROBE_RETRY_BACKOFF_MS;
  const sleep = options.sleep ?? defaultSleep;
  const brand = {
    envCandidates: (suffix: string): readonly string[] =>
      options.brandEnvPrefixes.map((prefix) => `${prefix}${suffix}`),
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

  return {
    async probe({ signal } = {}): Promise<CoreProviderAuthStatus> {
      if (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__) {
        return buildClaudeAuthStatusFromPayload(
          await readMockAuthInE2e('claude/auth'),
        );
      }
      const probeEnv = await resolveCleanProbeEnvironment(options);
      const executable = await resolveBinary(probeEnv);
      // The person's own folder, wherever the daemon was started: a project's
      // `.claude` settings must not take part, nor a folder others may write.
      const home =
        (options.os === 'win32'
          ? probeEnv.USERPROFILE
          : probeEnv.HOME
        )?.trim() || homedir();
      // A missing home would make spawn report the executable as missing.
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

      return enrichClaudePlanTypeWithTier(
        buildClaudeAuthStatusFromPayload(payload),
        {
          os: options.os,
          env: probeEnv,
          exec,
          readFileUtf8,
        },
      );
    },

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
        // Fail-closed: matches desktop `hasUserSuppliedProviderCredential`.
        return false;
      }
    },
  };
}
