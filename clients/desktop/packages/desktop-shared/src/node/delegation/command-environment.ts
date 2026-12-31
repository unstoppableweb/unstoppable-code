import path from 'node:path';

export const DARWIN_DELEGATION_SHARED_TEMPORARY_ROOTS: readonly string[] =
  Object.freeze(['/private/tmp', '/tmp', '/private/var/tmp', '/var/tmp']);

export interface DelegationCommandEnvironmentOptions {
  readonly platform?: NodeJS.Platform;
  readonly systemRoot?: string;
  readonly commandPath?: string;
  readonly temporaryDirectory?: string;
}

export function delegationCommandEnvironment(
  directories: readonly string[],
  options: DelegationCommandEnvironmentOptions = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (
    directories.some(
      (directory) =>
        !pathApi.isAbsolute(directory) ||
        directory.includes(pathApi.delimiter) ||
        directory.includes('\0'),
    )
  )
    throw new Error('Invalid delegated command directory');
  const captured = commandPathEntries(options.commandPath, platform);
  const temporary: Record<string, string> =
    options.temporaryDirectory &&
    pathApi.isAbsolute(options.temporaryDirectory) &&
    !options.temporaryDirectory.includes('\0')
      ? {
          TMPDIR: options.temporaryDirectory,
          TMP: options.temporaryDirectory,
          TEMP: options.temporaryDirectory,
        }
      : {};
  if (platform === 'win32') {
    const systemRoot = options.systemRoot;
    if (
      !systemRoot ||
      !pathApi.isAbsolute(systemRoot) ||
      systemRoot.includes(pathApi.delimiter) ||
      systemRoot.includes('\0')
    )
      throw new Error('Windows system directory is unavailable');
    const system32 = pathApi.join(systemRoot, 'System32');
    return {
      PATH: uniqueEntries([
        ...directories,
        ...captured,
        system32,
        systemRoot,
        pathApi.join(system32, 'WindowsPowerShell', 'v1.0'),
      ]).join(pathApi.delimiter),
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      ComSpec: pathApi.join(system32, 'cmd.exe'),
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      ...temporary,
      ...gitIsolation('NUL'),
    };
  }
  return {
    PATH: uniqueEntries([
      ...directories,
      ...captured,
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ]).join(pathApi.delimiter),
    ...temporary,
    ...gitIsolation('/dev/null'),
  };
}

export const DARWIN_DELEGATION_RUNTIME_READ_ROOTS: readonly string[] =
  Object.freeze([
    '/System/Library',
    '/usr/bin',
    '/usr/lib',
    '/usr/libexec',
    '/usr/sbin',
    '/usr/share',
    '/usr/standalone',
    '/private/etc',
    '/etc',
    '/private/var/db/timezone',
    '/Library/Developer',
    '/Library/Frameworks',
    '/Applications/Xcode.app',
  ]);

const PRIVATE_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.codex',
  '.claude',
  '.ssh',
  '.aws',
  '.kube',
  '.config',
  '.canopy',
  '.gnupg',
  '.docker',
]);

const HOME_PREFIX_RUNTIME_DIRECTORIES: readonly string[] = [
  'lib',
  'libexec',
  'include',
  'versions',
];

const HOME_EXECUTABLE_DIRECTORIES: ReadonlySet<string> = new Set([
  'bin',
  'sbin',
  'shims',
]);

export interface DelegationToolchainReadRootOptions {
  readonly home: string;
  readonly platform?: NodeJS.Platform;
  readonly excludedRoots?: readonly string[];
}

export function delegationToolchainReadRoots(
  entries: readonly string[],
  options: DelegationToolchainReadRootOptions,
): string[] {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const home = pathApi.resolve(options.home);
  const sharedTemporaryRoots =
    platform === 'darwin' ? DARWIN_DELEGATION_SHARED_TEMPORARY_ROOTS : [];
  const excluded = (options.excludedRoots ?? [])
    .filter((root) => pathApi.isAbsolute(root))
    .map((root) => pathApi.resolve(root));
  const grantable = (candidate: string): boolean =>
    candidate !== pathApi.parse(candidate).root &&
    !within(pathApi, candidate, home) &&
    !candidate
      .split(pathApi.sep)
      .some((segment) => PRIVATE_DIRECTORY_NAMES.has(segment.toLowerCase())) &&
    !excluded.some(
      (root) =>
        within(pathApi, candidate, root) || within(pathApi, root, candidate),
    );
  const roots: string[] = [];
  for (const raw of entries) {
    if (!raw || !pathApi.isAbsolute(raw) || raw.includes('\0')) continue;
    const directory = pathApi.resolve(raw);
    if (sharedTemporaryRoots.includes(directory)) continue;
    if (!grantable(directory)) continue;
    const name = pathApi.basename(directory).toLowerCase();
    if (
      within(pathApi, home, directory) &&
      !HOME_EXECUTABLE_DIRECTORIES.has(name)
    )
      continue;
    roots.push(directory);
    if (name !== 'bin' && name !== 'sbin') continue;
    const prefix = pathApi.dirname(directory);
    if (!grantable(prefix)) continue;
    if (
      !within(pathApi, home, prefix) &&
      !sharedTemporaryRoots.includes(prefix)
    )
      roots.push(prefix);
    else
      roots.push(
        ...[
          ...HOME_PREFIX_RUNTIME_DIRECTORIES,
          ...(sharedTemporaryRoots.includes(prefix) ? ['share'] : []),
        ]
          .map((name) => pathApi.join(prefix, name))
          .filter(grantable),
      );
  }
  if (platform === 'darwin')
    roots.push(...DARWIN_DELEGATION_RUNTIME_READ_ROOTS.filter(grantable));
  return uniqueEntries(roots);
}

export function delegationOutermostRoots(
  roots: readonly string[],
  options: { readonly platform?: NodeJS.Platform } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const absolute = uniqueEntries(
    roots
      .filter((root) => pathApi.isAbsolute(root))
      .map((root) => pathApi.resolve(root)),
  );
  const fences =
    platform === 'darwin' ? DARWIN_DELEGATION_SHARED_TEMPORARY_ROOTS : [];
  return absolute.filter(
    (root) =>
      !absolute.some(
        (other) =>
          other !== root &&
          within(pathApi, other, root) &&
          !fences.some(
            (fence) =>
              within(pathApi, other, fence) && within(pathApi, fence, root),
          ),
      ),
  );
}

function within(
  pathApi: typeof path.posix,
  root: string,
  candidate: string,
): boolean {
  const relative = pathApi.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !pathApi.isAbsolute(relative))
  );
}

function commandPathEntries(
  commandPath: string | undefined,
  platform: NodeJS.Platform,
): string[] {
  if (!commandPath) return [];
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return commandPath
    .split(pathApi.delimiter)
    .map((entry) => entry.trim())
    .filter(
      (entry) => entry && pathApi.isAbsolute(entry) && !entry.includes('\0'),
    );
}

function uniqueEntries(entries: readonly string[]): string[] {
  return Array.from(new Set(entries));
}

function gitIsolation(nullDevice: string): Record<string, string> {
  return {
    GIT_CONFIG_GLOBAL: nullDevice,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.hooksPath',
    GIT_CONFIG_VALUE_1: nullDevice,
    GIT_CONFIG_KEY_2: 'core.excludesFile',
    GIT_CONFIG_VALUE_2: nullDevice,
    GIT_CONFIG_KEY_3: 'core.attributesFile',
    GIT_CONFIG_VALUE_3: nullDevice,
  };
}
