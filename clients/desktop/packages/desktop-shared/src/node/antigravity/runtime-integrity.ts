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

/**
 * Google's Developer ID designated requirement for the pinned macOS CLI.
 * The identifier excludes Google's other signed tools, such as the IDE's
 * language server, and the certificate fields admit only a Developer ID
 * Application leaf, not a development certificate from the same team.
 */
const ANTIGRAVITY_CODE_REQUIREMENT = [
  'anchor apple generic',
  'identifier "cli"',
  'certificate 1[field.1.2.840.113635.100.6.2.6] exists',
  'certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
  'certificate leaf[subject.OU] = "EQHXZ8M8AV"',
].join(' and ');

const CODESIGN = '/usr/bin/codesign';
const VERIFY_TIMEOUT_MS = 60_000;

/** Names the file to PowerShell without quoting it into the command. */
export const ANTIGRAVITY_SIGNATURE_FILE_ENV = 'ANTIGRAVITY_SIGNATURE_FILE';

/**
 * Subject attributes of Google's Authenticode certificate for the pinned
 * Windows CLI. The serial number is Google LLC's Delaware registration, so
 * another organization issued the same name does not match. The Windows
 * executable carries no identifier comparable to the macOS `cli` clause, so
 * the digest check binds the file to the specific pinned product release.
 */
const ANTIGRAVITY_WINDOWS_SUBJECT = [
  'O=Google LLC',
  'C=US',
  'SERIALNUMBER=3582691',
];

/**
 * Reports the embedded signature as one JSON line. A catalog-signed system
 * file reports type Catalog, and an unsigned or altered file a status other
 * than Valid.
 */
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

/**
 * Whether a signature report describes a valid embedded Authenticode
 * signature from Google LLC. `subject` holds one certificate attribute per
 * line.
 */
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
/**
 * Linux has no OS signature, so only the pinned build is accepted. Google's
 * installer now installs a newer release, so the copy points at Settings,
 * which installs the pinned one.
 */
const ANTIGRAVITY_UNPINNED_EXECUTABLE_MESSAGE = `This Antigravity CLI isn't Google's ${ANTIGRAVITY_RUNTIME_VERSION} release. Install Antigravity CLI ${ANTIGRAVITY_RUNTIME_VERSION} from Settings.`;
/** An identity change can be a genuine reinstall, so it asks for a retry. */
const ANTIGRAVITY_CHANGED_EXECUTABLE_MESSAGE =
  'The Antigravity CLI changed during launch. Try again.';

/**
 * Identify the file examined by the signature check. Windows also hashes
 * the pinned bytes on cache hits and immediately before each spawn.
 */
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
/** One check per file identity, shared by launches that start together. */
const pending = new Map<string, Promise<void>>();

const execFileAsync = promisify(execFile);

function changedDuringLaunch(detail: string, cause?: unknown): Error {
  return Object.assign(new Error(ANTIGRAVITY_CHANGED_EXECUTABLE_MESSAGE), {
    cause: Object.assign(new Error(detail), { cause }),
  });
}

/** The identity now on disk, or undefined once the file is gone. */
async function identityNow(file: string): Promise<string | undefined> {
  try {
    return fileIdentity(await stat(file, { bigint: true }));
  } catch {
    return undefined;
  }
}

function refusal(cause?: unknown): Error {
  // The copy stays generic; the cause keeps codesign's exit, stderr or
  // timeout, or the digest failure, for logs, so a slow host is
  // distinguishable from a bad file.
  const platform = hostPlatformOperatingSystem();
  let message = ANTIGRAVITY_UNVERIFIED_EXECUTABLE_MESSAGE;
  if (platform === 'linux') message = ANTIGRAVITY_UNPINNED_EXECUTABLE_MESSAGE;
  if (platform === 'win32') message = ANTIGRAVITY_WINDOWS_VERIFICATION_MESSAGE;
  return Object.assign(new Error(message), { cause });
}

/**
 * Compare managed, PATH and override copies to the digest for the host.
 * Windows additionally requires Google's embedded Authenticode signature.
 *
 * The bytes are hashed through one handle that must be the inode identified
 * before the check (`before`), so swapping a parent directory while the hash
 * runs cannot get one file hashed and another cached. Two accepted residuals
 * remain (docs/planning/2026-11-13-antigravity-followups/
 * platform-performance.md, Residual risk): the spawn still opens the path
 * after the pre-spawn re-check, and a FUSE file system the user mounts can
 * serve different bytes under an unchanged identity.
 */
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

/**
 * The Windows check: Windows PowerShell's Authenticode verdict and signer.
 * The child gets only the variables PowerShell needs, with its module path
 * pinned to the system directory, so neither the host environment nor a
 * profile can replace the cmdlet that reads the signature.
 */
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

/**
 * Runs the platform check once for this identity and records the verdict
 * only when the file still has that identity afterward: bytes replaced while
 * the check was reading them are not the bytes verified.
 */
function verifyIdentity(file: string, before: BigIntStats): Promise<void> {
  const identity = fileIdentity(before);
  const key = `${file}\0${identity}`;
  const existing = pending.get(key);
  if (existing) return existing;
  const verification = (async (): Promise<void> => {
    try {
      // macOS requires Google's Developer ID signature; Linux the pinned digest.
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
      // A reinstall caught mid-read is a change, not an unsigned file.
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
  // A caller that was cancelled no longer awaits the shared run.
  verification.catch(() => undefined);
  pending.set(key, verification);
  return verification;
}

/**
 * Verifies the resolved native executable before it is spawned and returns the
 * real path to launch, so a later symlink retarget cannot redirect the spawn.
 * Resolution requires a pinned artifact for the host.
 */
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
  // A launch cancelled while its path resolved stops here, before the check.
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
    // A cancelled launch keeps its own reason, even when the run refused.
    signal?.throwIfAborted();
    throw error;
  } finally {
    if (stopWaiting) signal?.removeEventListener('abort', stopWaiting);
  }
  // The shared run still finishes and caches its verdict for other launches.
  signal?.throwIfAborted();
  return file;
}

// NTFS timestamps can change independently of the contents. A previously
// verified signature applies only after a fresh read matches the pinned hash.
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

/**
 * Re-checks a verified executable just before it is spawned, narrowing the
 * re-execution window to the spawn itself, and returns the identity it
 * confirmed: the exact file this launch runs. A caller that spawns that file
 * again later holds it to this identity (assertAntigravityExecutableIdentity),
 * since the shared verdict for the path can change in between.
 */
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

/** antigravityExecutableIdentityForLaunch, for a caller that spawns at once. */
export async function assertAntigravityExecutableUnchanged(
  file: string,
): Promise<void> {
  await antigravityExecutableIdentityForLaunch(file);
}

/**
 * Requires the file at `file` to be exactly the one a launch confirmed
 * earlier (`identity`). Doesn't consult the shared verdict: another launch
 * may have verified a different file at the same path since.
 */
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
