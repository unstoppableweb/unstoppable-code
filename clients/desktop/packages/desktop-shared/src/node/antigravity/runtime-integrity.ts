import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { promisify } from 'node:util';
import { verifyManagedExecutable } from '../managed-runtime/verification';
import { getAntigravityRuntimeArtifact } from './runtime-artifacts';
import { ANTIGRAVITY_RUNTIME_VERSION } from './runtime-metadata';

import {
  windowsPowerShellArguments,
  windowsPowerShellExecutable,
  windowsPowerShellModulePath,
  windowsSystemRoot,
} from './windows-powershell';

const ANTIGRAVITY_CODE_REQUIREMENT = [
  'anchor apple generic',
  'identifier "cli"',
  'certificate 1[field.1.2.840.113635.100.6.2.6] exists',
  'certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
  'certificate leaf[subject.OU] = "EQHXZ8M8AV"',
].join(' and ');

const CODESIGN = '/usr/bin/codesign';
const VERIFY_TIMEOUT_MS = 60_000;

export const ANTIGRAVITY_SIGNATURE_FILE_ENV = 'ANTIGRAVITY_SIGNATURE_FILE';

const ANTIGRAVITY_WINDOWS_SUBJECT = [
  'O=Google LLC',
  'C=US',
  'SERIALNUMBER=3582691',
];

const ANTIGRAVITY_WINDOWS_SIGNATURE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  `$signature = Get-AuthenticodeSignature -LiteralPath $env:${ANTIGRAVITY_SIGNATURE_FILE_ENV}`,
  '$certificate = $signature.SignerCertificate',
  "$subject = if ($null -eq $certificate) { '' } else { $certificate.SubjectName.Decode([System.Security.Cryptography.X509Certificates.X500DistinguishedNameFlags]::UseNewLines) }",
  '[pscustomobject]@{ status = [string]$signature.Status; type = [string]$signature.SignatureType; subject = $subject } | ConvertTo-Json -Compress',
].join('\n');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isAntigravityWindowsSignature(report: string): boolean {
  const lines = report
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const json = lines[lines.length - 1];
  if (!json) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return false;
  }
  if (
    !isRecord(parsed) ||
    parsed.status !== 'Valid' ||
    parsed.type !== 'Authenticode' ||
    typeof parsed.subject !== 'string'
  )
    return false;
  const attributes = new Set(parsed.subject.split(/\r?\n/));
  return ANTIGRAVITY_WINDOWS_SUBJECT.every((attribute) =>
    attributes.has(attribute),
  );
}

const ANTIGRAVITY_UNVERIFIED_EXECUTABLE_MESSAGE = `This Antigravity CLI isn't Google's signed release. Reinstall Antigravity CLI ${ANTIGRAVITY_RUNTIME_VERSION} from Google.`;
const ANTIGRAVITY_WINDOWS_VERIFICATION_MESSAGE = `Couldn't verify this Antigravity CLI as Google's signed release. Check that Windows PowerShell can verify signatures and reinstall CLI ${ANTIGRAVITY_RUNTIME_VERSION} from Settings.`;
const ANTIGRAVITY_UNPINNED_EXECUTABLE_MESSAGE = `This Antigravity CLI isn't Google's ${ANTIGRAVITY_RUNTIME_VERSION} release. Install Antigravity CLI ${ANTIGRAVITY_RUNTIME_VERSION} from Settings.`;
const ANTIGRAVITY_CHANGED_EXECUTABLE_MESSAGE =
  'The Antigravity CLI changed during launch. Try again.';

function fileIdentity(info: BigIntStats): string {
  return [
    info.dev,
    info.ino,
    info.size,
    info.mtimeNs,
    info.ctimeNs,
    info.mode,
  ].join(':');
}

const verified = new Map<string, string>();
const pending = new Map<string, Promise<void>>();

const execFileAsync = promisify(execFile);

function changedDuringLaunch(detail: string, cause?: unknown): Error {
  return Object.assign(new Error(ANTIGRAVITY_CHANGED_EXECUTABLE_MESSAGE), {
    cause: Object.assign(new Error(detail), { cause }),
  });
}

async function identityNow(file: string): Promise<string | undefined> {
  try {
    return fileIdentity(await stat(file, { bigint: true }));
  } catch {
    return undefined;
  }
}

function refusal(cause?: unknown): Error {
  const platform = hostPlatformOperatingSystem();
  let message = ANTIGRAVITY_UNVERIFIED_EXECUTABLE_MESSAGE;
  if (platform === 'linux') message = ANTIGRAVITY_UNPINNED_EXECUTABLE_MESSAGE;
  if (platform === 'win32') message = ANTIGRAVITY_WINDOWS_VERIFICATION_MESSAGE;
  return Object.assign(new Error(message), { cause });
}

async function verifyPinnedDigest(
  file: string,
  before: BigIntStats,
  signal?: AbortSignal,
): Promise<void> {
  const platform = hostPlatformOperatingSystem();
  const artifact =
    platform === 'linux' || platform === 'win32'
      ? getAntigravityRuntimeArtifact()
      : undefined;
  if (!artifact)
    throw new Error(`no Antigravity executable check for ${platform}`);
  const timeout = AbortSignal.timeout(VERIFY_TIMEOUT_MS);
  await verifyManagedExecutable(
    file,
    artifact.executableSha256,
    signal ? AbortSignal.any([signal, timeout]) : timeout,
    'Antigravity',
    before,
  );
}

async function currentIdentity(file: string): Promise<BigIntStats> {
  try {
    return await stat(file, { bigint: true });
  } catch (error) {
    throw refusal(error);
  }
}

async function verifyWindowsSignature(file: string): Promise<void> {
  const { stdout } = await execFileAsync(
    windowsPowerShellExecutable(),
    windowsPowerShellArguments(ANTIGRAVITY_WINDOWS_SIGNATURE_SCRIPT),
    {
      timeout: VERIFY_TIMEOUT_MS,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        SystemRoot: windowsSystemRoot(),
        PSModulePath: windowsPowerShellModulePath(),
        PSModuleAnalysisCachePath: 'NUL',
        [ANTIGRAVITY_SIGNATURE_FILE_ENV]: file,
      },
    },
  );
  if (!isAntigravityWindowsSignature(stdout))
    throw new Error('no valid Authenticode signature from Google LLC');
}

function verifyIdentity(file: string, before: BigIntStats): Promise<void> {
  const identity = fileIdentity(before);
  const key = `${file}\0${identity}`;
  const existing = pending.get(key);
  if (existing) return existing;
  const verification = (async (): Promise<void> => {
    try {
      if (hostPlatformOperatingSystem() === 'darwin')
        await execFileAsync(
          CODESIGN,
          ['--verify', '--strict', `-R=${ANTIGRAVITY_CODE_REQUIREMENT}`, file],
          { timeout: VERIFY_TIMEOUT_MS, env: {} },
        );
      else {
        await verifyPinnedDigest(file, before);
        if (hostPlatformOperatingSystem() === 'win32')
          await verifyWindowsSignature(file);
      }
    } catch (error) {
      if ((await identityNow(file)) !== identity)
        throw changedDuringLaunch(
          'executable changed during verification',
          error,
        );
      throw refusal(error);
    }
    if ((await identityNow(file)) !== identity)
      throw changedDuringLaunch('executable changed during verification');
    verified.set(file, identity);
  })().finally(() => pending.delete(key));
  verification.catch(() => undefined);
  pending.set(key, verification);
  return verification;
}

export async function verifyAntigravityExecutable(
  executable: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  let file: string;
  try {
    file = await realpath(executable);
  } catch (error) {
    throw refusal(error);
  }
  const before = await currentIdentity(file);
  signal?.throwIfAborted();
  if (!before.isFile()) throw refusal(new Error('not a regular file'));
  const identity = fileIdentity(before);
  if (verified.get(file) === identity) {
    if (hostPlatformOperatingSystem() === 'win32')
      await checkWindowsLaunchDigest(file, before, signal);
    return file;
  }
  verified.delete(file);
  let stopWaiting: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    stopWaiting = resolve;
    signal?.addEventListener('abort', stopWaiting, { once: true });
  });
  try {
    await Promise.race([verifyIdentity(file, before), aborted]);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    if (stopWaiting) signal?.removeEventListener('abort', stopWaiting);
  }
  signal?.throwIfAborted();
  return file;
}

async function checkWindowsLaunchDigest(
  file: string,
  before: BigIntStats,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await verifyPinnedDigest(file, before, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw refusal(error);
  }
}

export async function antigravityExecutableIdentityForLaunch(
  file: string,
  signal?: AbortSignal,
): Promise<string> {
  const identity = verified.get(file);
  if (identity === undefined)
    throw changedDuringLaunch('executable has no verified identity');
  await assertAntigravityExecutableIdentity(file, identity, signal);
  return identity;
}

export async function assertAntigravityExecutableUnchanged(
  file: string,
): Promise<void> {
  await antigravityExecutableIdentityForLaunch(file);
}

export async function assertAntigravityExecutableIdentity(
  file: string,
  identity: string,
  signal?: AbortSignal,
): Promise<void> {
  const current = await stat(file, { bigint: true }).catch(() => undefined);
  if (!current || fileIdentity(current) !== identity)
    throw changedDuringLaunch('executable changed since it was confirmed');
  if (hostPlatformOperatingSystem() === 'win32')
    await checkWindowsLaunchDigest(file, current, signal);
}
