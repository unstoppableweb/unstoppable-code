import { CANOPY_DAEMON_REFUSAL_EXIT_CODES } from '@canopy/core-transport';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type {
  ServiceDaemonRoot,
  ServicePlatform,
  ServiceReady,
  ServiceRecord,
  ServiceRef,
} from './backend';
import type { ServiceHost, ServiceRuntime } from './host';
import { serviceProgramName } from './members';
import {
  canonicalServicePaths,
  checkServiceFolder,
  installedVersionNamed,
  readInstalledVersions,
  recordedServicePaths,
  servicePaths,
  type InstalledVersion,
  type InstalledVersions,
  type ServicePaths,
} from './layout';
import { SERVICE_UNSET_ENVIRONMENT } from './vault';

export async function sameFolder(a: string, b: string): Promise<boolean> {
  if (!isAbsolute(a) || !isAbsolute(b)) return false;
  const real = (folder: string): Promise<string> =>
    realpath(folder).catch(() => resolve(folder));
  const [left, right] = await Promise.all([real(a), real(b)]);
  return left === right;
}

export function pathsFor(host: ServiceHost, ready: ServiceReady): ServicePaths {
  return servicePaths({
    home: host.home,
    dataHome: ready.dataHome,
    binHome: ready.binHome,
    cliName: host.cliName,
    build: host.build,
  });
}

export function serviceRefFor(
  host: ServiceHost,
  { manager }: ServicePlatform,
  ready: ServiceReady,
): ServiceRef {
  return manager.identify({ cliName: host.cliName, build: host.build, ready });
}

export async function servicePathsFor(
  paths: ServicePaths,
  mark: ServiceMark,
): Promise<ServicePaths> {
  return canonicalServicePaths(
    mark.kind === 'owned' ? recordedServicePaths(paths, mark.record) : paths,
  );
}

export type ServiceMark =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unowned' }
  | {
      readonly kind: 'owned';
      readonly record: ServiceRecord;
      readonly daemonRoot: ServiceDaemonRoot | null;
    };

export async function readServiceMark(
  { manager }: ServicePlatform,
  ref: ServiceRef,
): Promise<ServiceMark> {
  const text = await manager.readDefinition(ref);
  if (text === null) return { kind: 'absent' };
  const record = manager.parse(text);
  return record === null
    ? { kind: 'unowned' }
    : { kind: 'owned', record, daemonRoot: manager.parseDaemonRoot(text) };
}

export async function isRecordedAt(
  record: ServiceRecord,
  paths: ServicePaths,
): Promise<boolean> {
  const { root } = record;
  const launcher = record.launcher ?? undefined;
  return (
    (root === undefined || (await sameFolder(root, paths.root))) &&
    (launcher === undefined ||
      (basename(launcher) === basename(paths.launcher) &&
        (await sameFolder(dirname(launcher), paths.bin))))
  );
}

export async function ownedServicePaths(
  platform: ServicePlatform,
  ref: ServiceRef,
  managerPaths: ServicePaths,
): Promise<
  | { readonly kind: 'owned'; readonly paths: ServicePaths }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unowned' }
> {
  const mark = await readServiceMark(platform, ref);
  if (mark.kind !== 'owned') return mark;
  return {
    kind: 'owned',
    paths: recordedServicePaths(managerPaths, mark.record),
  };
}

export type RecordedRootProblem =
  | { readonly kind: 'missing' }
  | { readonly kind: 'moved'; readonly real: string };

export async function recordedRootProblem(
  host: ServiceHost,
  { folders }: ServicePlatform,
  root: string,
): Promise<RecordedRootProblem | null> {
  if ((await realpath(root).catch(() => null)) === null)
    return { kind: 'missing' };
  const real = await checkServiceFolder(root, host.home, folders);
  return real === root ? null : { kind: 'moved', real };
}

export async function isServiceOnDataRoot(
  { manager }: ServicePlatform,
  text: string | null,
  runtime: ServiceRuntime,
): Promise<boolean> {
  const recorded = text === null ? null : manager.parseDaemonRoot(text);
  return (
    recorded !== null &&
    recorded.runtimeMode === runtime.runtimeMode &&
    (await sameFolder(recorded.dataRoot, runtime.dataRoot))
  );
}

export async function readServiceVersions(
  { layout, lastGood }: ServicePlatform,
  paths: ServicePaths,
  cliName: string,
  mark: ServiceMark,
): Promise<InstalledVersions> {
  const linked = await readInstalledVersions(paths, cliName);
  const named = async (name: string | null): Promise<InstalledVersion | null> =>
    name === null ? null : installedVersionNamed(paths.root, name, cliName);
  const program = mark.kind === 'owned' ? mark.record.program : undefined;
  return {
    versions: linked.versions,
    current:
      layout.program === 'current'
        ? linked.current
        : await named(
            program === undefined ? null : basename(dirname(program)),
          ),
    lastGood: await named(await lastGood.read(paths)),
  };
}

export async function recordServiceLastGood(
  { lastGood }: Pick<ServicePlatform, 'lastGood'>,
  paths: ServicePaths,
  version: string,
): Promise<void> {
  await lastGood.write(paths, version);
}

export function serviceDefinitionText(
  { manager, layout }: ServicePlatform,
  host: ServiceHost,
  paths: ServicePaths,
  runtime: ServiceRuntime,
  version: string,
): string {
  return manager.render({
    description: host.description,
    program: join(
      layout.program === 'current' ? paths.current : join(paths.root, version),
      serviceProgramName(host.os, host.daemonName),
    ),
    args: host.daemonArgs({
      dataRoot: runtime.dataRoot,
      runtimeMode: runtime.runtimeMode,
    }),
    refusalExitCodes: CANOPY_DAEMON_REFUSAL_EXIT_CODES,
    unsetEnvironment: SERVICE_UNSET_ENVIRONMENT,
    stateFolder: layout.stateFolder ? paths.stateFolder : null,
    record: {
      root: paths.root,
      launcher: layout.commandLink ? paths.launcher : null,
    },
  });
}
