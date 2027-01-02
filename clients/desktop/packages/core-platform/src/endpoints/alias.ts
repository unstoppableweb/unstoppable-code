import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, realpath, symlink } from 'node:fs/promises';
import path from 'node:path';
import type {
  PlatformOperatingSystem,
  PlatformSocketAlias,
} from '@canopy/core-runtime';

const ALIAS_ROOT: Record<'darwin' | 'linux', string> = {
  darwin: '/private/tmp',
  linux: '/tmp',
};

export class EndpointAliasError extends Error {
  override readonly name = 'EndpointAliasError';
  readonly code = 'failed_precondition';
}

function code(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

export function socketAlias(
  os: Exclude<PlatformOperatingSystem, 'win32'>,
  dataRoot: string,
  runtimeDirectory: string,
  uid: number,
  aliasRoot: string = ALIAS_ROOT[os],
): PlatformSocketAlias {
  const directory = path.posix.join(aliasRoot, `canopy-${uid}`);
  const hash = createHash('sha256')
    .update(path.posix.resolve(dataRoot))
    .digest('hex')
    .slice(0, 16);
  return {
    directory,
    link: path.posix.join(directory, hash),
    runtimeDirectory,
  };
}

async function privateDirectory(directory: string, uid: number): Promise<void> {
  const refuse = (): never => {
    throw new EndpointAliasError('Endpoint alias directory is not private.');
  };
  let created = false;
  try {
    await mkdir(directory, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (code(error) !== 'EEXIST') refuse();
  }
  const before = await lstat(directory).catch(refuse);
  if (!before.isDirectory() || before.uid !== uid) refuse();
  if (created) await chmod(directory, 0o700).catch(refuse);
  const stat = created ? await lstat(directory).catch(refuse) : before;
  if (
    !stat.isDirectory() ||
    stat.uid !== uid ||
    (stat.mode & 0o777) !== 0o700 ||
    stat.dev !== before.dev ||
    stat.ino !== before.ino
  )
    refuse();
}

async function verifyLink(
  alias: PlatformSocketAlias,
  uid: number,
): Promise<void> {
  const refuse = (): never => {
    throw new EndpointAliasError('Endpoint alias is foreign.');
  };
  const stat = await lstat(alias.link).catch(refuse);
  if (!stat.isSymbolicLink() || stat.uid !== uid) refuse();
  if ((await realpath(alias.link).catch(refuse)) !== alias.runtimeDirectory)
    refuse();
}

export async function socketAliasTargetPresent(
  alias: PlatformSocketAlias,
): Promise<boolean> {
  try {
    await lstat(alias.runtimeDirectory);
    return true;
  } catch (error) {
    return code(error) !== 'ENOENT';
  }
}

export async function ensureSocketAlias(
  alias: PlatformSocketAlias,
  uid: number,
): Promise<void> {
  if (!(await socketAliasTargetPresent(alias)))
    throw new EndpointAliasError('Endpoint alias target is absent.');
  await privateDirectory(alias.directory, uid);
  try {
    await symlink(alias.runtimeDirectory, alias.link);
  } catch (error) {
    if (code(error) !== 'EEXIST')
      throw new EndpointAliasError('Endpoint alias could not be created.');
  }
  await verifyLink(alias, uid);
}

export async function verifySocketAlias(
  alias: PlatformSocketAlias,
  uid: number,
): Promise<void> {
  const stat = await lstat(alias.directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700)
    throw new EndpointAliasError('Endpoint alias directory is not private.');
  await verifyLink(alias, uid);
}
