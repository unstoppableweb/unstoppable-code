import { lstat, readdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { delegationCommandPrivatePaths, errorCode } from './native-policy';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { DARWIN_DELEGATION_SHARED_TEMPORARY_ROOTS } from './command-environment';
import {
  CODEX_DELEGATION_READ_ONLY_PROFILE,
  CODEX_DELEGATION_WRITE_PROFILE,
} from '@canopy/execution-engine/node/codex-runtime/confined-sandbox';

export { CODEX_DELEGATION_READ_ONLY_PROFILE, CODEX_DELEGATION_WRITE_PROFILE };

export type CodexDelegationSandboxProfileName =
  | typeof CODEX_DELEGATION_READ_ONLY_PROFILE
  | typeof CODEX_DELEGATION_WRITE_PROFILE;

type FilesystemAccess = 'read' | 'write' | 'deny';

export type CodexDelegationSandboxProfile = {
  readonly filesystem: Record<string, FilesystemAccess>;
  readonly network: { readonly enabled: false };
};

export interface CodexDelegationSandboxOptions {
  readonly platform?: NodeJS.Platform;
  readonly cwd: string;
  readonly writePaths?: readonly string[];
  readonly readRoots?: readonly string[];
  readonly gitRoots?: readonly string[];
  readonly gitPrivateRoots?: readonly string[];
  readonly runtimeRoots?: readonly string[];
  readonly toolchainReadRoots?: readonly string[];
  readonly temporaryDirectory?: string;
  readonly missingPaths?: readonly string[];
  readonly ambientSecretDirectory: string;
}

async function holdsNothing(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isFile()) return info.size === 0;
    return info.isDirectory() && (await readdir(path)).length === 0;
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(errorCode(error) ?? '');
  }
}

export async function missingCodexGuardedPaths({
  cwd,
  gitRoots = [],
  gitPrivateRoots = [],
}: Pick<
  CodexDelegationSandboxOptions,
  'cwd' | 'gitRoots' | 'gitPrivateRoots'
>): Promise<string[]> {
  const guarded = [
    `${cwd}/.codex`,
    `${cwd}/.aws`,
    ...gitRoots.map((root) => `${root}/modules`),
    ...gitPrivateRoots,
  ];
  const missing = await Promise.all(guarded.map(holdsNothing));
  return guarded.filter((_, index) => missing[index]);
}

const CWD_PRIVATE_NAMES = [
  '.env',
  '.codex',
  '.claude',
  '.ssh',
  '.aws',
  '.npmrc',
  '.netrc',
];

const CWD_PRIVATE_FOLDERS = ['.codex', '.claude', '.ssh', '.aws'];

function readOnlyFilesystem(
  options: CodexDelegationSandboxOptions,
): Record<string, FilesystemAccess> {
  const platform = options.platform ?? hostOperatingSystem();
  const gitRoots = options.gitRoots ?? [];
  const entries = (
    paths: readonly string[] | undefined,
    access: FilesystemAccess,
  ): [string, FilesystemAccess][] =>
    (paths ?? []).map((entry) => [entry, access]);
  return {
    ...Object.fromEntries(
      entries(
        platform === 'darwin' ? DARWIN_DELEGATION_SHARED_TEMPORARY_ROOTS : [],
        'deny',
      ),
    ),
    ...Object.fromEntries(
      entries(delegationCommandPrivatePaths(options.cwd, gitRoots), 'deny'),
    ),
    [options.ambientSecretDirectory]: 'deny',
    ':minimal': 'read',
    [options.cwd]: 'read',
    ...Object.fromEntries(entries(options.readRoots, 'read')),
    ...Object.fromEntries(entries(options.runtimeRoots, 'read')),
    ...Object.fromEntries(
      entries(
        options.toolchainReadRoots?.filter(
          (root) =>
            platform !== 'darwin' ||
            !DARWIN_DELEGATION_SHARED_TEMPORARY_ROOTS.includes(root),
        ),
        'read',
      ),
    ),
    ...Object.fromEntries(
      entries(
        CWD_PRIVATE_NAMES.map((name) => `${options.cwd}/${name}`),
        'deny',
      ),
    ),
    ...Object.fromEntries(entries(gitRoots, 'read')),
    ...Object.fromEntries(
      entries(
        gitRoots.flatMap((root) =>
          ['modules', 'modules/**'].map((suffix) => `${root}/${suffix}`),
        ),
        'deny',
      ),
    ),
    ...Object.fromEntries(entries(options.gitPrivateRoots, 'deny')),
    ...(options.temporaryDirectory
      ? { [options.temporaryDirectory]: 'write' }
      : {}),
  };
}

function denyMissingByPattern(
  filesystem: Record<string, FilesystemAccess>,
  options: CodexDelegationSandboxOptions,
): Record<string, FilesystemAccess> {
  const platform = options.platform ?? hostOperatingSystem();
  const missingPaths = options.missingPaths ?? [];
  if (platform !== 'linux') return filesystem;
  const isDeniedByName = (path: string): boolean =>
    filesystem[`${posix.dirname(path)}/**/${posix.basename(path)}/**`] ===
    'deny';
  return Object.fromEntries(
    Object.entries(filesystem).flatMap(
      ([path, access]): [string, FilesystemAccess][] => {
        if (access !== 'deny' || !missingPaths.includes(path))
          return [[path, access]];
        return isDeniedByName(path) ? [] : [[`${path}/**`, access]];
      },
    ),
  );
}

function hidePrivateFilesOneByOne(
  filesystem: Record<string, FilesystemAccess>,
  options: CodexDelegationSandboxOptions,
): Record<string, FilesystemAccess> {
  if ((options.platform ?? hostOperatingSystem()) !== 'linux')
    return filesystem;
  const folders = CWD_PRIVATE_FOLDERS.map((name) => `${options.cwd}/${name}`);
  const isInDeniedModules = (path: string): boolean =>
    path.endsWith('/modules/**') &&
    filesystem[path.slice(0, -'/**'.length)] === 'deny';
  return Object.fromEntries(
    Object.entries(filesystem)
      .filter(([path]) => !isInDeniedModules(path))
      .map(([path, access]) => [
        path,
        folders.includes(path) ? 'read' : access,
      ]),
  );
}

export function buildCodexDelegationPermissionProfiles(
  options: CodexDelegationSandboxOptions,
): Partial<
  Record<CodexDelegationSandboxProfileName, CodexDelegationSandboxProfile>
> {
  const strict = denyMissingByPattern(readOnlyFilesystem(options), options);
  const readOnly = hidePrivateFilesOneByOne(strict, options);
  const gitRoots = new Set(options.gitRoots ?? []);
  const writes = (options.writePaths ?? []).filter(
    (entry) => strict[entry] !== 'deny' && !gitRoots.has(entry),
  );
  const network = { enabled: false } as const;
  return {
    [CODEX_DELEGATION_READ_ONLY_PROFILE]: { filesystem: readOnly, network },
    ...(writes.length
      ? {
          [CODEX_DELEGATION_WRITE_PROFILE]: {
            filesystem: {
              ...(writes.includes(options.cwd) ? strict : readOnly),
              ...Object.fromEntries(
                writes.map((entry): [string, FilesystemAccess] => [
                  entry,
                  'write',
                ]),
              ),
            },
            network,
          },
        }
      : {}),
  };
}
