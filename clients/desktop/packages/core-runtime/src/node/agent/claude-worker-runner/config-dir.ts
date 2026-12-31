import { posix, win32 } from 'node:path';
import { isClaudeWorkerAbsolutePath } from '../claude-worker-launch/env';
import {
  ClaudeWorkerLaunchRefusedError,
  type ClaudeLaunchPlatform,
} from '../claude-worker-launch/types';

export interface ClaudeWorkerWorkspaceProfile {
  readonly claudeConfigDir?: string;
  readonly homeDir?: string;
}

export interface ResolveClaudeWorkerConfigDirInput {
  readonly platform: ClaudeLaunchPlatform;
  /** Explicit runner/caller override (highest precedence). */
  readonly explicitConfigDir?: string;
  /** Per-workspace profile (`CLAUDE_CONFIG_DIR` and/or `HOME` override). */
  readonly workspaceProfile?: ClaudeWorkerWorkspaceProfile;
  /** Daemon env snapshot (`CLAUDE_CONFIG_DIR`, `HOME`, win32 `USERPROFILE`). */
  readonly daemonEnv?: Readonly<Record<string, string | undefined>>;
  /** Host fallback home directory (used only for `effectiveConfigDir`). */
  readonly defaultHomeDir?: string;
}

export interface ResolvedClaudeWorkerConfigDir {
  /** Validated absolute path to pass into `ClaudeWorkerLaunchPorts.claudeConfigDir`. */
  readonly claudeConfigDir?: string;
  /** Effective Claude config folder shared by auth, launch, and transcript reads. */
  readonly effectiveConfigDir?: string;
  /** `<effectiveConfigDir>/projects` for transcript root admission. */
  readonly transcriptProjectsRoot?: string;
  /** Validated `HOME` override (from workspace profile or daemon env). */
  readonly homeDirOverride?: string;
}

const PLATFORMS = new Set<string>(['darwin', 'linux', 'win32']);
const WIN32_DEVICE_NS = /^(?:[\\/]{2}[?.](?:[\\/]|$))/;
const WIN32_DRIVE_ABS = /^[A-Za-z]:\\/;
const WIN32_UNC_SHARE = /^\\\\[^\\/?*<>|"]+\\[^\\/?*<>|"]+(?:\\|$)/;

function refuse(what: string): never {
  throw new ClaudeWorkerLaunchRefusedError(
    'invalid_option_value',
    `The Claude worker launch has an invalid ${what}.`,
  );
}

const pathApi = (p: ClaudeLaunchPlatform): typeof posix =>
  p === 'win32' ? win32 : posix;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function isFullyQualifiedPath(
  platform: ClaudeLaunchPlatform,
  value: string,
): boolean {
  if (!isClaudeWorkerAbsolutePath(platform, value)) return false;
  if (platform !== 'win32') return true;
  if (WIN32_DEVICE_NS.test(value)) return false;
  return WIN32_DRIVE_ABS.test(value) || WIN32_UNC_SHARE.test(value);
}

function validatePath(
  platform: ClaudeLaunchPlatform,
  value: unknown,
  what: string,
  allowBlankAsUnset: boolean,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') refuse(what);
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    if (allowBlankAsUnset) return undefined;
    refuse(what);
  }
  if (
    trimmed !== value ||
    !isClaudeWorkerAbsolutePath(platform, value) ||
    (platform === 'win32' && WIN32_DEVICE_NS.test(value))
  )
    refuse(what);
  const normalized = pathApi(platform).resolve(value);
  if (!isFullyQualifiedPath(platform, normalized)) refuse(what);
  return normalized;
}

function readDaemonEnvKey(
  platform: ClaudeLaunchPlatform,
  env: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string | undefined {
  if (env === undefined) return undefined;
  if (platform !== 'win32') {
    if (!Object.prototype.hasOwnProperty.call(env, name)) return undefined;
    const raw: unknown = env[name];
    return validatePath(platform, raw, `daemon ${name}`, true);
  }
  let found: string | undefined;
  let seenRaw: string | undefined;
  for (const [key, raw] of Object.entries(env)) {
    if (key.toUpperCase() !== name.toUpperCase()) continue;
    if (raw === undefined) continue;
    if (typeof raw !== 'string') refuse(`daemon ${name}`);
    if (seenRaw !== undefined && seenRaw !== raw) refuse(`daemon ${name}`);
    seenRaw = raw;
    found = validatePath(platform, raw, `daemon ${name}`, true);
  }
  return found;
}

const samePath = (
  platform: ClaudeLaunchPlatform,
  a: string,
  b: string,
): boolean =>
  platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * Resolves one consistent Claude config folder for auth admission, worker
 * launch (`CLAUDE_CONFIG_DIR`), and transcript root pinning.
 *
 * Precedence:
 * 1. `explicitConfigDir` (blank refused)
 * 2. `workspaceProfile.claudeConfigDir` (blank refused)
 * 3. `workspaceProfile.homeDir` -> `<home>/.claude` (blank refused)
 * 4. `daemonEnv.CLAUDE_CONFIG_DIR` (blank treated as unset)
 * 5. `daemonEnv.HOME` (or `USERPROFILE` on win32) -> `<home>/.claude`
 *    (always pinned when relocated, `defaultHomeDir` is omitted, or Windows
 *    `USERPROFILE` disagrees with `HOME` since launch env drops `HOME` on win32)
 * 6. `defaultHomeDir` -> `effectiveConfigDir` only (`claudeConfigDir` omitted)
 */
export function resolveClaudeWorkerConfigDir(
  input: ResolveClaudeWorkerConfigDirInput,
): ResolvedClaudeWorkerConfigDir {
  if (!isRecord(input) || !PLATFORMS.has(input.platform)) refuse('platform');
  const { platform } = input;
  const api = pathApi(platform);

  if (input.workspaceProfile !== undefined && !isRecord(input.workspaceProfile))
    refuse('workspace profile');
  if (input.daemonEnv !== undefined && !isRecord(input.daemonEnv))
    refuse('daemon environment');

  const explicitDir = validatePath(
    platform,
    input.explicitConfigDir,
    'Claude config folder',
    false,
  );
  const profileDir = validatePath(
    platform,
    input.workspaceProfile?.claudeConfigDir,
    'workspace Claude config folder',
    false,
  );
  const profileHome = validatePath(
    platform,
    input.workspaceProfile?.homeDir,
    'workspace HOME override',
    false,
  );
  const daemonConfigDir = readDaemonEnvKey(
    platform,
    input.daemonEnv,
    'CLAUDE_CONFIG_DIR',
  );
  // Eagerly validate both HOME and USERPROFILE on win32 so launch-time
  // case-conflict refusals agree with config-dir resolution.
  const daemonHomeVar = readDaemonEnvKey(platform, input.daemonEnv, 'HOME');
  const daemonUserProfile =
    platform === 'win32'
      ? readDaemonEnvKey(platform, input.daemonEnv, 'USERPROFILE')
      : undefined;
  const daemonHome = daemonHomeVar ?? daemonUserProfile;
  const defaultHome = validatePath(
    platform,
    input.defaultHomeDir,
    'default home directory',
    false,
  );

  const homeDirOverride = profileHome ?? daemonHome;
  const childMatchesDefaultHome =
    daemonHome !== undefined &&
    defaultHome !== undefined &&
    samePath(platform, daemonHome, defaultHome) &&
    (platform !== 'win32' ||
      (daemonUserProfile !== undefined &&
        samePath('win32', daemonUserProfile, daemonHome)));

  const relocatedDaemonHome =
    daemonHome !== undefined && !childMatchesDefaultHome
      ? daemonHome
      : undefined;

  const claudeConfigDir =
    explicitDir ??
    profileDir ??
    (profileHome !== undefined
      ? api.join(profileHome, '.claude')
      : undefined) ??
    daemonConfigDir ??
    (relocatedDaemonHome !== undefined
      ? api.join(relocatedDaemonHome, '.claude')
      : undefined);

  const effectiveConfigDir =
    claudeConfigDir ??
    (defaultHome !== undefined ? api.join(defaultHome, '.claude') : undefined);

  if (
    claudeConfigDir !== undefined &&
    !isFullyQualifiedPath(platform, claudeConfigDir)
  )
    refuse('Claude config folder');
  if (
    effectiveConfigDir !== undefined &&
    !isFullyQualifiedPath(platform, effectiveConfigDir)
  )
    refuse('effective Claude config folder');

  const transcriptProjectsRoot =
    effectiveConfigDir !== undefined
      ? api.join(effectiveConfigDir, 'projects')
      : undefined;
  if (
    transcriptProjectsRoot !== undefined &&
    !isFullyQualifiedPath(platform, transcriptProjectsRoot)
  )
    refuse('transcript projects root');

  return {
    ...(claudeConfigDir !== undefined && { claudeConfigDir }),
    ...(effectiveConfigDir !== undefined && {
      effectiveConfigDir,
      transcriptProjectsRoot,
    }),
    ...(homeDirOverride !== undefined && { homeDirOverride }),
  };
}
