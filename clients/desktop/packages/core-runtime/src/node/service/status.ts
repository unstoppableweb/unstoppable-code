import * as path from 'node:path';
import {
  ServiceNotOursError,
  type ServicePlatform,
  type ServiceRef,
  type ServiceStartup,
  type ServiceState,
} from './backend';
import {
  isRemovalUnfinished,
  readServiceChange,
  type ServiceChangeRead,
  type ServiceLiveWork,
} from './change-record';
import { serviceMemberNames, type ServiceHost } from './host';
import { checkServiceSource, serviceSourceAt } from './install-tree';
import {
  lstatIfPresent,
  readLauncherState,
  readServiceTreeReceipt,
  serviceVersionName,
  type InstalledVersions,
  type ServiceLauncherState,
  type ServicePaths,
} from './layout';
import { serviceLiveWork } from './operation';
import {
  pathsFor,
  readServiceMark,
  readServiceVersions,
  servicePathsFor,
  serviceRefFor,
  type ServiceMark,
} from './registration';
import {
  sampleServiceRoot,
  serviceRootReader,
  type ServiceRootSample,
} from './service-root';

export type ServiceRegistration = 'absent' | 'ours' | 'not_ours' | 'damaged';

export type ServiceConditionState =
  | 'not_installed'
  | 'waiting'
  | 'starting'
  | 'running'
  | 'stopped'
  | 'failing'
  | 'removing';

export interface ServiceStatusSummary {
  readonly support: {
    readonly canInstall: boolean;
    readonly code: string | null;
  };
  readonly registration: ServiceRegistration;
  readonly state: ServiceConditionState;
  readonly serving: 'service' | 'other_daemon' | 'none' | 'unknown';
  readonly version: {
    readonly installed: string | null;
    readonly lastGood: string | null;
  };
  readonly source: {
    readonly kind: 'app' | 'archive';
    readonly present: boolean;
  } | null;
  readonly liveWork: ServiceLiveWork | 'unknown';
  readonly lastChange:
    | {
        readonly operationId: string;
        readonly kind: string;
        readonly outcome: string | null;
        readonly code: string | null;
        readonly time: string;
      }
    | 'unreadable'
    | null;
}

export interface ServiceStatusRead {
  readonly kind: 'read';
  readonly summary: ServiceStatusSummary;
  readonly ref: ServiceRef;
  readonly paths: ServicePaths;
  readonly state: ServiceState;
  readonly startup: ServiceStartup;
  readonly versions: InstalledVersions;
  readonly launcher: ServiceLauncherState | null;
  readonly dataRoot: string | null;
  readonly sample: ServiceRootSample;
  readonly change: ServiceChangeRead;
}

export type ServiceStatusResult =
  | { readonly kind: 'unreachable'; readonly detail: string }
  | ServiceStatusRead;

type SampledDaemon =
  | Extract<ServiceRootSample, { kind: 'probed' }>['daemon']
  | { readonly kind: 'unread' };

async function installSupport(
  host: ServiceHost,
): Promise<ServiceStatusSummary['support']> {
  const no = (code: string): ServiceStatusSummary['support'] => ({
    canInstall: false,
    code,
  });
  const { buildVersion, source } = host;
  if (!host.packaged || buildVersion === undefined || source === undefined)
    return no('not_packaged');
  if (serviceVersionName(buildVersion) === undefined)
    return no('unusable_version');
  const refusal = await checkServiceSource(
    serviceSourceAt(source, host.os),
    serviceMemberNames(host),
  );
  return refusal === null ? { canInstall: true, code: null } : no(refusal);
}

async function registrationOf(
  { manager }: ServicePlatform,
  ref: ServiceRef,
  mark: ServiceMark,
  state: ServiceState,
  versions: InstalledVersions,
): Promise<ServiceRegistration> {
  if (mark.kind === 'unowned') return 'not_ours';
  try {
    await manager.assertOurs(ref, state);
  } catch (error) {
    if (error instanceof ServiceNotOursError) return 'not_ours';
    throw error;
  }
  if (mark.kind === 'absent') return state.installed ? 'damaged' : 'absent';
  return mark.daemonRoot === null || versions.current === null
    ? 'damaged'
    : 'ours';
}

function servingOf(
  state: ServiceState,
  daemon: SampledDaemon,
): ServiceStatusSummary['serving'] {
  if (daemon.kind === 'unread') return 'unknown';
  if (daemon.kind === 'none') return 'none';
  return state.pid > 0 && daemon.pid === state.pid ? 'service' : 'other_daemon';
}

export function serviceConditionOf(
  state: ServiceState,
  serving: ServiceStatusSummary['serving'],
  removalUnfinished: boolean,
): ServiceConditionState {
  if (removalUnfinished && !state.enabled) return 'removing';
  if (!state.installed && state.pid === 0) return 'not_installed';
  if (state.startProblem !== null || state.phase === 'failed') return 'failing';
  const alive = state.pid > 0 || state.phase === 'retrying';
  if (state.enabled && serving === 'other_daemon' && alive) return 'waiting';
  switch (state.phase) {
    case 'retrying':
      return 'failing';
    case 'starting':
    case 'reloading':
      return 'starting';
    case 'active':
      return serving === 'none' ? 'starting' : 'running';
    case 'stopping':
    case 'inactive':
      return 'stopped';
  }
}

async function sourceOf(
  paths: ServicePaths,
  { current }: InstalledVersions,
  cliName: string,
): Promise<ServiceStatusSummary['source']> {
  if (current === null) return null;
  const receipt = await readServiceTreeReceipt(
    path.join(paths.root, current.name),
    cliName,
  );
  const source = receipt?.source;
  return source === undefined
    ? null
    : {
        kind: source.kind,
        present: (await lstatIfPresent(source.path)) !== null,
      };
}

function lastChangeOf(
  change: ServiceChangeRead,
): ServiceStatusSummary['lastChange'] {
  if (change.kind === 'none') return null;
  if (change.kind === 'unread') return 'unreadable';
  const { operationId, kind, outcome, code, startedAt, finishedAt } =
    change.record;
  return { operationId, kind, outcome, code, time: finishedAt ?? startedAt };
}

export async function readServiceStatus(
  host: ServiceHost,
  platform: ServicePlatform,
): Promise<ServiceStatusResult> {
  const { manager, layout } = platform;
  const preflight = await manager.preflight();
  if (preflight.kind === 'unreachable') return preflight;
  const ref = serviceRefFor(host, platform, preflight);
  const mark = await readServiceMark(platform, ref);
  const paths = await servicePathsFor(pathsFor(host, preflight), mark);
  const state = await manager.status(ref);
  const [startup, versions, launcher, support] = await Promise.all([
    manager.readStartup(host.user),
    readServiceVersions(platform, paths, host.cliName, mark),
    layout.commandLink ? readLauncherState(paths) : null,
    installSupport(host),
  ]);
  const reader = serviceRootReader(host, mark);
  const dataRoot = reader?.dataRoot ?? null;
  const change: ServiceChangeRead =
    dataRoot === null
      ? { kind: 'none' }
      : await readServiceChange(dataRoot, ref);
  const sample: ServiceRootSample =
    reader === null
      ? {
          kind: 'unread',
          unread: { kind: 'unread', reason: 'unknown_data_root' },
        }
      : await sampleServiceRoot({
          runtime: reader,
          platform,
          ref,
          state,
          buildVersion: host.buildVersion,
          readSelection: (secureDataRoot) =>
            host.readVaultSelection({ os: host.os, secureDataRoot }),
        });
  const daemon = sample.kind === 'probed' ? sample.daemon : sample.unread;
  const serving = servingOf(state, daemon);
  return {
    kind: 'read',
    summary: {
      support,
      registration: await registrationOf(platform, ref, mark, state, versions),
      state: serviceConditionOf(state, serving, isRemovalUnfinished(change)),
      serving,
      version: {
        installed: versions.current?.buildVersion ?? null,
        lastGood: versions.lastGood?.buildVersion ?? null,
      },
      source: await sourceOf(paths, versions, host.cliName),
      liveWork: serviceLiveWork(state, daemon),
      lastChange: lastChangeOf(change),
    },
    ref,
    paths,
    state,
    startup,
    versions,
    launcher,
    dataRoot,
    sample,
    change,
  };
}
