import { constants as fsConstants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { extractServiceArchive, ServiceArchiveError } from './archive';
import type { ServiceTreeUser } from './backend';
import {
  serviceMemberNames,
  type MaintainedPlatform,
  type ServiceHost,
} from './host';
import {
  discardServiceStaging,
  makeServiceStaging,
  markServiceLastGood,
  publishServiceTree,
  readServiceTreeIdentity,
  serviceVersionName,
  type InstalledVersions,
  type ServicePaths,
} from './layout';
import { serviceReleaseMembers } from './members';

export type ServiceArchiveRefusal =
  | { readonly kind: 'no_file' }
  | { readonly kind: 'unusable'; readonly detail: string }
  | { readonly kind: 'other_product' }
  | { readonly kind: 'installed_identity_unread'; readonly tree: string }
  | {
      readonly kind: 'other_flavor';
      readonly staged: string;
      readonly current: string;
    }
  | { readonly kind: 'other_arch'; readonly program: string }
  | { readonly kind: 'version_unread' }
  | { readonly kind: 'not_newer'; readonly buildVersion: string }
  | {
      readonly kind: 'in_use';
      readonly version: string;
      readonly users: readonly ServiceTreeUser[];
    }
  | { readonly kind: 'foreign'; readonly path: string }
  | { readonly kind: 'current'; readonly version: string };

export type StagedArchive =
  | {
      readonly kind: 'staged';
      readonly version: string;
      readonly buildVersion: string;
    }
  | { readonly kind: 'same'; readonly buildVersion: string }
  | { readonly kind: 'refused'; readonly refusal: ServiceArchiveRefusal };

export async function stageUpdateArchive(options: {
  readonly host: ServiceHost;
  readonly platform: MaintainedPlatform;
  readonly paths: ServicePaths;
  readonly archive: string;
  readonly installed: { readonly name: string; readonly buildVersion: string };
}): Promise<StagedArchive> {
  const archive = await open(
    options.archive,
    fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
  ).catch(() => null);
  if (archive === null)
    return { kind: 'refused', refusal: { kind: 'no_file' } };
  try {
    return await stageOpenArchive({
      host: options.host,
      platform: options.platform,
      paths: options.paths,
      installed: options.installed,
      archive,
    });
  } finally {
    await archive.close();
  }
}

async function stageOpenArchive(options: {
  readonly host: ServiceHost;
  readonly platform: MaintainedPlatform;
  readonly paths: ServicePaths;
  readonly archive: FileHandle;
  readonly installed: { readonly name: string; readonly buildVersion: string };
}): Promise<StagedArchive> {
  const { host, platform, paths, installed, archive } = options;
  const { maintenance, processes } = platform;
  const refused = (refusal: ServiceArchiveRefusal): StagedArchive => ({
    kind: 'refused',
    refusal,
  });
  if (!(await archive.stat()).isFile()) return refused({ kind: 'no_file' });
  const members = serviceReleaseMembers(serviceMemberNames(host));
  const staging = await makeServiceStaging(paths, host.cliName);
  let published = false;
  try {
    try {
      await extractServiceArchive({
        archive,
        destination: staging,
        os: host.os,
        members,
        list: host.listArchive,
      });
    } catch (error) {
      if (!(error instanceof ServiceArchiveError)) throw error;
      return refused({ kind: 'unusable', detail: error.message });
    }
    const staged = await readServiceTreeIdentity(staging, host.daemonName);
    if (staged?.brandId !== host.brandId)
      return refused({ kind: 'other_product' });
    const tree = join(paths.root, installed.name);
    const current = await readServiceTreeIdentity(tree, host.daemonName);
    if (current === null)
      return refused({ kind: 'installed_identity_unread', tree });
    if (staged.flavor !== current.flavor)
      return refused({
        kind: 'other_flavor',
        staged: staged.flavor,
        current: current.flavor,
      });
    for (const name of [host.cliName, host.daemonName])
      if (!(await maintenance.isProgramForArch(join(staging, name), host.arch)))
        return refused({ kind: 'other_arch', program: name });
    const buildVersion = await host.readCliVersion(
      join(staging, host.cliName),
      maintenance.programEnvironment,
    );
    const version =
      buildVersion === null ? undefined : serviceVersionName(buildVersion);
    if (buildVersion === null || version === undefined)
      return refused({ kind: 'version_unread' });
    if (buildVersion === installed.buildVersion)
      return { kind: 'same', buildVersion };
    if (!host.isOlderBuild(installed.buildVersion, buildVersion))
      return refused({ kind: 'not_newer', buildVersion });
    const root = await realpath(paths.root);
    const inUse = (await processes.executables()).filter(
      ({ pid, executable }) =>
        pid !== process.pid && executable.startsWith(`${join(root, version)}/`),
    );
    if (inUse.length > 0)
      return refused({ kind: 'in_use', version, users: inUse });
    const outcome = await publishServiceTree({
      paths,
      staging,
      cliName: host.cliName,
      buildVersion,
      version,
    });
    if (outcome.kind === 'foreign')
      return refused({ kind: 'foreign', path: outcome.path });
    if (outcome.kind === 'current')
      return refused({ kind: 'current', version });
    published = true;
    return { kind: 'staged', version, buildVersion };
  } finally {
    if (!published) await discardServiceStaging(staging, host.cliName);
  }
}

export async function advanceLastGood(
  host: ServiceHost,
  paths: ServicePaths,
  { current, lastGood }: Pick<InstalledVersions, 'current' | 'lastGood'>,
  ready: { readonly buildVersion: string },
): Promise<string | null> {
  if (
    current === null ||
    current.buildVersion !== ready.buildVersion ||
    current.name === lastGood?.name ||
    (lastGood !== null &&
      !host.isOlderBuild(lastGood.buildVersion, current.buildVersion))
  )
    return null;
  await markServiceLastGood(paths, current.name);
  return current.buildVersion;
}
