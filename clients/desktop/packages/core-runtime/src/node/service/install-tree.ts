import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ServiceOs } from './backend';
import {
  clearStagingMarker,
  discardServiceStaging,
  isOwnVersionLink,
  lstatIfPresent,
  makeServiceStaging,
  readServiceTreeReceipt,
  SERVICE_RECEIPT,
  ServiceLayoutError,
  type InstalledVersion,
  type ServicePaths,
  type ServiceTreeReceipt,
  type ServiceTreeSource,
} from './layout';
import {
  serviceAppMemberPath,
  serviceAppMembers,
  serviceReleaseMembers,
  type ServiceMember,
  type ServiceMemberNames,
} from './members';

const DESKTOP_RECEIPT = '.cli-install.json';

export interface ServiceSource extends ServiceTreeSource {
  readonly os: ServiceOs;
  readonly folder: string;
}

export function serviceFolderAt(folder: string, os: ServiceOs): ServiceSource {
  return { kind: 'archive', os, folder, path: folder };
}

export function serviceSourceAt(folder: string, os: ServiceOs): ServiceSource {
  const resources = path.dirname(folder);
  const parts = os === 'linux' ? ['cli'] : ['cli', 'bin'];
  if (
    !parts.includes(path.basename(folder)) ||
    path.basename(resources).toLowerCase() !== 'resources'
  )
    return serviceFolderAt(folder, os);
  const contents = path.dirname(resources);
  return {
    kind: 'app',
    os,
    folder: resources,
    path: os === 'darwin' ? path.dirname(contents) : contents,
  };
}

export function serviceSourceMembers(
  source: ServiceSource,
  names: ServiceMemberNames,
): readonly ServiceMember[] {
  return source.kind === 'app'
    ? serviceAppMembers(names)
    : serviceReleaseMembers(names);
}

function memberPath(source: ServiceSource, member: ServiceMember): string {
  return path.join(
    source.folder,
    source.kind === 'app' ? serviceAppMemberPath(member) : member.name,
  );
}

async function isUsableFile(
  file: string,
  executable: boolean,
): Promise<boolean> {
  const stat = await lstatIfPresent(file);
  return (
    stat?.isFile() === true &&
    stat.size > 0 &&
    (!executable || (stat.mode & 0o111) !== 0)
  );
}

async function hasMember(
  source: ServiceSource,
  member: ServiceMember,
): Promise<boolean> {
  const at = memberPath(source, member);
  if (member.kind !== 'folder')
    return isUsableFile(at, member.kind === 'program' && source.os !== 'win32');
  const stat = await lstatIfPresent(at);
  if (stat === null && member.optional === true) return true;
  if (!stat?.isDirectory()) return false;
  if (member.optional !== true && (await fs.readdir(at)).length === 0)
    return false;
  for (const name of member.contents ?? [])
    if (!(await isUsableFile(path.join(at, name), false))) return false;
  return true;
}

export async function hasServiceMembers(
  source: ServiceSource,
  members: readonly ServiceMember[],
): Promise<boolean> {
  for (const member of members)
    if (!(await hasMember(source, member))) return false;
  return true;
}

export type ServiceSourceRefusal =
  | 'packaged_layout'
  | 'desktop_managed'
  | 'incomplete';

export async function checkServiceSource(
  source: ServiceSource,
  names: ServiceMemberNames,
): Promise<ServiceSourceRefusal | null> {
  if (source.kind === 'app' && names.os === 'linux') return 'packaged_layout';
  if (
    source.kind === 'archive' &&
    (await lstatIfPresent(path.join(source.folder, DESKTOP_RECEIPT)))
  )
    return 'desktop_managed';
  return (await hasServiceMembers(source, serviceSourceMembers(source, names)))
    ? null
    : 'incomplete';
}

const REFUSED_MODES = { archive: 0o7022, app: 0o7002 };

async function copyMember(
  from: string,
  to: string,
  source: ServiceSource,
): Promise<void> {
  const stat = await fs.lstat(from);
  if (
    stat.isSymbolicLink() ||
    (!stat.isDirectory() && !stat.isFile()) ||
    (source.os !== 'win32' && (stat.mode & REFUSED_MODES[source.kind]) !== 0) ||
    (source.kind === 'archive' && stat.isFile() && stat.nlink !== 1)
  )
    throw new ServiceLayoutError(`Unsafe CLI distribution member: ${from}`);
  if (stat.isDirectory()) {
    await fs.mkdir(to, { mode: 0o755 });
    for (const entry of await fs.readdir(from))
      await copyMember(path.join(from, entry), path.join(to, entry), source);
    return;
  }
  const mode = stat.mode & 0o755;
  const input = await fs.open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await input.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino)
      throw new ServiceLayoutError(
        `CLI distribution member changed during copy: ${from}`,
      );
    const output = await fs.open(to, 'wx', mode);
    try {
      await output.chmod(mode);
      await pipeline(input.createReadStream(), output.createWriteStream());
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

async function assertPlainParents(
  source: ServiceSource,
  file: string,
): Promise<void> {
  let ancestor = source.folder;
  const parents = path.relative(source.folder, path.dirname(file));
  for (const component of parents.split(path.sep)) {
    ancestor = path.join(ancestor, component);
    if (!(await fs.lstat(ancestor)).isDirectory())
      throw new ServiceLayoutError(
        `Unsafe CLI distribution member: ${ancestor}`,
      );
  }
}

async function sourceIdentity(
  source: ServiceSource,
  members: readonly ServiceMember[],
): Promise<string> {
  const seen: string[] = [];
  for (const member of members) {
    const stat = await lstatIfPresent(memberPath(source, member));
    seen.push(
      stat === null
        ? 'absent'
        : [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':'),
    );
  }
  return seen.join('\n');
}

export async function copyServiceMembers(
  source: ServiceSource,
  members: readonly ServiceMember[],
  destination: string,
): Promise<void> {
  const before = await sourceIdentity(source, members);
  for (const member of members) {
    const from = memberPath(source, member);
    if (member.optional === true && (await lstatIfPresent(from)) === null)
      continue;
    await assertPlainParents(source, from);
    const to = path.join(destination, member.name);
    await fs.mkdir(path.dirname(to), { recursive: true, mode: 0o755 });
    await copyMember(from, to, source);
  }
  if ((await sourceIdentity(source, members)) !== before)
    throw new ServiceLayoutError(
      `${source.path} changed while it was copied. Try again.`,
    );
}

export type ServiceTreePlan =
  | { readonly kind: 'copy' | 'reuse' }
  | { readonly kind: 'other_version'; readonly installed: string }
  | { readonly kind: 'foreign'; readonly path: string };

export async function planServiceTree(options: {
  readonly paths: ServicePaths;
  readonly cliName: string;
  readonly buildVersion: string;
  readonly version: string;
  readonly current: InstalledVersion | null;
  readonly registered: boolean;
}): Promise<ServiceTreePlan> {
  const { paths, cliName, version, current, registered } = options;
  if (registered && current !== null && current.name !== version)
    return { kind: 'other_version', installed: current.buildVersion };
  if (current === null && (await lstatIfPresent(paths.current)) !== null) {
    const own = await isOwnVersionLink(
      paths.root,
      path.basename(paths.current),
      cliName,
    );
    if (registered || !own)
      throw new ServiceLayoutError(
        own
          ? `The service's current link names no installed version: ${paths.current}. Run ${cliName} service remove, then install again.`
          : `${paths.current} isn't a version link ${cliName} service install recognizes. Move it aside, then install again.`,
      );
  }
  const tree = path.join(paths.root, version);
  const existing = await lstatIfPresent(tree);
  if (existing === null) return { kind: 'copy' };
  const receipt = existing.isDirectory()
    ? await readServiceTreeReceipt(tree, cliName)
    : null;
  return receipt?.buildVersion === options.buildVersion
    ? { kind: 'reuse' }
    : { kind: 'foreign', path: tree };
}

export async function copyServiceTree(options: {
  readonly paths: ServicePaths;
  readonly source: ServiceSource;
  readonly names: ServiceMemberNames;
  readonly buildVersion: string;
  readonly version: string;
}): Promise<void> {
  const { paths, source, names } = options;
  const { cliName } = names;
  const members = serviceSourceMembers(source, names);
  const staging = await makeServiceStaging(paths, cliName);
  const tree = path.join(paths.root, options.version);
  try {
    await copyServiceMembers(source, members, staging);
    const copied = serviceFolderAt(staging, names.os);
    if (!(await hasServiceMembers(copied, members)))
      throw new ServiceLayoutError('The copied CLI is incomplete.');
    const receipt: ServiceTreeReceipt = {
      version: 1,
      cliName,
      buildVersion: options.buildVersion,
      source: { kind: source.kind, path: source.path },
    };
    await fs.writeFile(
      path.join(staging, SERVICE_RECEIPT),
      `${JSON.stringify(receipt)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    await fs.chmod(staging, 0o755);
    await fs.rename(staging, tree);
  } catch (error) {
    await discardServiceStaging(staging, cliName);
    throw error;
  }
  await clearStagingMarker(tree);
}
