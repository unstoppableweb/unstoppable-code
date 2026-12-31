export const LINUX_SYSTEM_GIT_PATH = '/usr/bin/git';

export const MAC_COMMAND_LINE_TOOLS_GIT_PATH =
  '/Library/Developer/CommandLineTools/usr/bin/git';

export const MAC_HOMEBREW_GIT_PATHS: readonly [
  '/opt/homebrew/bin/git',
  '/usr/local/bin/git',
] = ['/opt/homebrew/bin/git', '/usr/local/bin/git'];

export interface LinuxGitCandidate {
  path: string;
  source: 'login-path' | 'system';
}

export interface GitCandidatePaths {
  join(this: void, ...parts: string[]): string;
  isAbsolute(this: void, value: string): boolean;
}

const GIT_VERSION_RE = /\bgit version\s+\S+/i;
const NUMERIC_GIT_VERSION_RE = /\bgit version\s+\d+\.\d+\S*/i;

export function parseGitVersion(
  output: string,
  options?: { numeric?: boolean },
): string | null {
  const pattern = options?.numeric ? NUMERIC_GIT_VERSION_RE : GIT_VERSION_RE;
  return output.match(pattern)?.[0].trim() ?? null;
}

export const GIT_ATTRIBUTE_SOURCE_MIN_VERSION: readonly [
  number,
  number,
  number,
] = [2, 41, 0];

export function parseGitVersionNumbers(
  banner: string,
): [number, number, number] | null {
  const match = /\bgit version (\d+)\.(\d+)(?:\.(\d+))?/i.exec(banner);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? '0')];
}

export function gitVersionSupportsAttributeSource(banner: string): boolean {
  const version = parseGitVersionNumbers(banner);
  if (!version) return false;
  for (let index = 0; index < version.length; index++) {
    const required = GIT_ATTRIBUTE_SOURCE_MIN_VERSION[index] ?? 0;
    if (version[index] !== required) return version[index] > required;
  }
  return true;
}

function getPathGitCandidates(pathValue: string): string[] {
  const candidates = new Set<string>();
  for (const directory of pathValue.split(':')) {
    if (!directory.startsWith('/')) continue;
    const segments = directory.split('/').filter(Boolean);
    candidates.add(`/${[...segments, 'git'].join('/')}`);
  }
  return Array.from(candidates);
}

export function getLinuxGitCandidates(loginPath: string): LinuxGitCandidate[] {
  const candidates = getPathGitCandidates(loginPath).map(
    (path): LinuxGitCandidate => ({ path, source: 'login-path' }),
  );
  if (!candidates.some(({ path }) => path === LINUX_SYSTEM_GIT_PATH)) {
    candidates.push({ path: LINUX_SYSTEM_GIT_PATH, source: 'system' });
  }
  return candidates;
}

export function isMacGitShim(candidate: string): boolean {
  return (
    candidate === '/usr/bin/git' ||
    candidate === '/usr/bin/xcrun' ||
    candidate.includes('/Library/Homebrew/shims/')
  );
}

export function getMacGitCandidates(input: {
  readonly loginPath: string;
  readonly developerDir: string | null;
  readonly paths: GitCandidatePaths;
}): string[] {
  const { join, isAbsolute } = input.paths;
  const candidates = input.loginPath
    .split(':')
    .filter((directory) => isAbsolute(directory))
    .map((directory) => join(directory, 'git'));
  candidates.push(MAC_COMMAND_LINE_TOOLS_GIT_PATH);
  if (input.developerDir !== null && isAbsolute(input.developerDir)) {
    candidates.push(join(input.developerDir, 'usr/bin/git'));
  }
  candidates.push(...MAC_HOMEBREW_GIT_PATHS);
  return candidates;
}

function isNonBlank(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function getWindowsGitCandidates(input: {
  readonly programFiles?: string;
  readonly programFilesX86?: string;
  readonly localAppData?: string;
  readonly join: (this: void, ...parts: string[]) => string;
}): string[] {
  const { join, localAppData } = input;
  const candidates = [input.programFiles, input.programFilesX86]
    .filter(isNonBlank)
    .flatMap((base) => [
      join(base, 'Git', 'cmd', 'git.exe'),
      join(base, 'Git', 'bin', 'git.exe'),
    ]);
  if (isNonBlank(localAppData)) {
    candidates.push(
      join(localAppData, 'Git', 'cmd', 'git.exe'),
      join(localAppData, 'Git', 'bin', 'git.exe'),
      join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe'),
      join(localAppData, 'Programs', 'Git', 'bin', 'git.exe'),
    );
  }
  return candidates;
}

export function parseWhereExeOutput(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export type GitExecutableDetectionMode = 'linux' | 'probe' | 'optional';

export function getGitExecutableDetectionMode(
  os: string,
  arch: string,
): GitExecutableDetectionMode {
  if (os === 'linux' && (arch === 'x64' || arch === 'arm64')) return 'linux';
  return os === 'darwin' || os === 'win32' ? 'probe' : 'optional';
}

export interface GitExecutableRequirement<Platform extends string> {
  platform: Platform;
  required: boolean;
}

export function getGitExecutableRequirement<Platform extends string>(
  os: Platform,
  arch: string,
): GitExecutableRequirement<Platform> {
  return {
    platform: os,
    required: getGitExecutableDetectionMode(os, arch) !== 'optional',
  };
}

export function shouldJoinGitExecutableDetection(
  os: string,
  force: boolean,
): boolean {
  return !force || os === 'darwin';
}

export function selectLinuxExplicitGitChoice(input: {
  readonly saved: string | null;
  readonly override: string | undefined;
  readonly discovered: string | null;
}): string | null {
  if (input.saved) return input.saved;
  return input.override && input.override !== input.discovered
    ? input.override
    : null;
}

export function getGitExecutableProbeOrder(
  os: string,
  candidates: readonly string[],
): string[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (os === 'darwin' && isMacGitShim(candidate)) return false;
    const key = os === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface GitExecutableStatusShape<
  Platform extends string,
  Source extends string,
> {
  platform: Platform;
  required: boolean;
  checkedAt: string;
  ready: boolean;
  path: string | null;
  version: string | null;
  source: Source;
  wingetAvailable: boolean;
  error?: string;
}

export function shapeGitExecutableStatus<
  Platform extends string,
  Source extends string,
>(
  requirement: GitExecutableRequirement<Platform>,
  checkedAt: string,
  values: {
    readonly ready: boolean;
    readonly path: string | null;
    readonly version: string | null;
    readonly source: Source;
    readonly wingetAvailable: boolean;
    readonly error?: string;
  },
): GitExecutableStatusShape<Platform, Source> {
  return {
    platform: requirement.platform,
    required: requirement.required,
    checkedAt,
    ready: values.ready,
    path: values.path,
    version: values.version,
    source: values.source,
    wingetAvailable: values.wingetAvailable,
    ...(values.error ? { error: values.error } : {}),
  };
}
