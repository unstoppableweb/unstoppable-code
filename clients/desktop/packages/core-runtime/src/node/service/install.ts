import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import {
  ServiceNotOursError,
  type ServiceInstallOutcome,
  type ServicePlatform,
  type ServiceReady,
  type ServiceRef,
  type ServiceStartup,
} from './backend';
import {
  beginServiceChange,
  isInstallUnfinished,
  isRemovalUnfinished,
  readServiceChange,
  type ServiceChangeRead,
  type ServiceChangeWriter,
  type ServiceOutcome,
  type ServiceReply,
} from './change-record';
import {
  serviceMemberNames,
  type ServiceHost,
  type ServiceRuntime,
} from './host';
import {
  checkServiceSource,
  copyServiceTree,
  planServiceTree,
  serviceSourceAt,
  type ServiceSource,
  type ServiceSourceRefusal,
} from './install-tree';
import {
  clearServiceLeftovers,
  ensureServiceFolder,
  linkServiceLauncher,
  pointServiceCurrent,
  prepareServiceRoot,
  prepareServiceStateFolder,
  serviceVersionName,
  type ServiceLauncherState,
  type ServicePaths,
} from './layout';
import {
  errorDetail,
  finishRecordedChange,
  serviceDataRoot,
  withServiceLock,
  type ServiceBusy,
  type ServiceProgressListener,
} from './operation';
import {
  isRecordedAt,
  pathsFor,
  readServiceMark,
  readServiceVersions,
  recordServiceLastGood,
  sameFolder,
  serviceDefinitionText,
  serviceRefFor,
  type ServiceMark,
} from './registration';
import { removeServiceUnderLock, type ServiceRemoveDetail } from './remove';
import { waitForInstalledService, waitForService } from './start';
import {
  isServiceVaultOnKeyFile,
  keyFileVerdict,
  SERVICE_KEY_FILE_BACKEND,
  type KeyFileVerdict,
  type ServiceVaultSelection,
  type ServiceVaultStatus,
} from './vault';
import type {
  ServiceDaemonHolder,
  ServiceDaemonProbe,
  ServiceWaitOutcome,
} from './wait';

const PREPARE_TIMEOUT_MS = 30_000;

export interface ServiceInstallFacts {
  readonly ref: ServiceRef;
  readonly paths: ServicePaths;
  readonly version: string;
  readonly buildVersion: string;
  readonly copied: boolean;
  readonly dataRoot: string;
  readonly secureDataRoot: string;
  readonly startup: ServiceStartup;
  readonly launcher: {
    readonly state: ServiceLauncherState;
    readonly createdBin: boolean;
  } | null;
}

type Ready = Extract<ServiceWaitOutcome, { kind: 'ready' }>;

export type ServiceKeyFileResult =
  | { readonly kind: 'not_requested' | 'unsupported' | 'conflict' }
  | { readonly kind: 'in_use'; readonly chosenNow: boolean }
  | { readonly kind: 'not_in_use' }
  | { readonly kind: 'save_failed'; readonly detail: string }
  | {
      readonly kind: 'refused';
      readonly reason: Extract<KeyFileVerdict, { kind: 'refused' }>['reason'];
    };

export interface ServiceRegistered {
  readonly facts: ServiceInstallFacts;
  readonly start: ServiceInstallOutcome;
  readonly keyFileSaved: boolean;
}

export interface ServiceServingInstall extends ServiceRegistered {
  readonly kind: 'serving';
  readonly ready: Ready;
  readonly vault: ServiceVaultStatus;
  readonly waitedFor: readonly ServiceDaemonHolder[];
  readonly selection: ServiceVaultSelection;
  readonly keyFile: ServiceKeyFileResult;
}

export type ServiceInstallDetail =
  | { readonly kind: 'not_packaged' | 'data_override' | 'vault_unsupported' }
  | { readonly kind: 'unusable_version'; readonly buildVersion: string }
  | { readonly kind: 'unreachable'; readonly detail: string }
  | { readonly kind: 'home_mismatch'; readonly managerHome: string }
  | { readonly kind: 'source'; readonly refusal: ServiceSourceRefusal }
  | ServiceBusy
  | { readonly kind: 'unowned'; readonly ref: ServiceRef }
  | {
      readonly kind: 'installed_elsewhere';
      readonly root: string;
      readonly launcher: string;
      readonly paths: ServicePaths;
    }
  | { readonly kind: 'vault_other_choice'; readonly secureDataRoot: string }
  | {
      readonly kind: 'removal_unfinished';
      readonly removal: ServiceRemoveDetail;
    }
  | { readonly kind: 'other_version'; readonly installed: string }
  | { readonly kind: 'foreign'; readonly path: string }
  | { readonly kind: 'error'; readonly message: string }
  | (ServiceRegistered & {
      readonly kind: 'start_refused';
      readonly reason: string;
    })
  | (ServiceRegistered & {
      readonly kind: 'not_ready';
      readonly outcome: Exclude<ServiceWaitOutcome, { kind: 'ready' }>;
    })
  | (ServiceRegistered & {
      readonly kind: 'other_build';
      readonly ready: Ready;
    })
  | (ServiceRegistered & {
      readonly kind: 'gone';
      readonly ready: Ready;
      readonly last: ServiceDaemonProbe;
    })
  | (ServiceRegistered & {
      readonly kind: 'waiting';
      readonly holder: ServiceDaemonHolder;
    })
  | ServiceServingInstall;

export interface ServiceInstallResult {
  readonly reply: ServiceReply;
  readonly detail: ServiceInstallDetail;
}

interface Ended {
  readonly outcome: ServiceOutcome;
  readonly code: string | null;
  readonly detail: ServiceInstallDetail;
}

const ended = (
  outcome: ServiceOutcome,
  code: string | null,
  detail: ServiceInstallDetail,
): Ended => ({ outcome, code, detail });

const failedWith = (error: unknown): Ended =>
  ended(error instanceof ServiceNotOursError ? 'not_ours' : 'failed', 'error', {
    kind: 'error',
    message: errorDetail(error),
  });

interface Install {
  readonly host: ServiceHost;
  readonly platform: ServicePlatform;
  readonly managerPaths: ServicePaths;
  readonly ref: ServiceRef;
  readonly runtime: ServiceRuntime;
  readonly source: ServiceSource;
  readonly buildVersion: string;
  readonly version: string;
  readonly vaultKeyFile: boolean;
  readonly operationId: string;
  readonly onProgress: ServiceProgressListener;
}

async function checkInstall(
  host: ServiceHost,
  platform: ServicePlatform,
  vaultKeyFile: boolean,
): Promise<
  | Ended
  | {
      readonly ready: ServiceReady;
      readonly source: ServiceSource;
      readonly buildVersion: string;
      readonly version: string;
    }
> {
  const { buildVersion } = host;
  if (!host.packaged || buildVersion === undefined || host.source === undefined)
    return ended('source_invalid', 'not_packaged', { kind: 'not_packaged' });
  const version = serviceVersionName(buildVersion);
  if (version === undefined)
    return ended('source_invalid', 'unusable_version', {
      kind: 'unusable_version',
      buildVersion,
    });
  if (host.dataOverride())
    return ended('failed', 'data_override', { kind: 'data_override' });
  const ready = await platform.manager.preflight();
  if (ready.kind === 'unreachable')
    return ended('failed', 'manager_unreachable', ready);
  if (ready.home !== undefined && !(await sameFolder(ready.home, host.home)))
    return ended('failed', 'home_mismatch', {
      kind: 'home_mismatch',
      managerHome: ready.home,
    });
  const source = serviceSourceAt(host.source, host.os);
  const refusal = await checkServiceSource(source, serviceMemberNames(host));
  if (refusal !== null)
    return ended('source_invalid', refusal, { kind: 'source', refusal });
  const paths = pathsFor(host, ready);
  const { folder } = serviceRefFor(host, platform, ready);
  for (const checked of [
    paths.root,
    ...(platform.layout.commandLink ? [paths.bin] : []),
    ...(folder === null ? [] : [folder]),
  ])
    await platform.folders.assertPrivate(checked, host.home);
  if (vaultKeyFile && !host.selectVault.supportsKeyFile(host.os))
    return ended('failed', 'vault_unsupported', { kind: 'vault_unsupported' });
  return { ready, source, buildVersion, version };
}

export async function installService(
  host: ServiceHost,
  platform: ServicePlatform,
  request: {
    readonly operationId?: string;
    readonly vaultKeyFile?: boolean;
    readonly onProgress: ServiceProgressListener;
  },
): Promise<ServiceInstallResult> {
  const { onProgress } = request;
  const operationId = request.operationId ?? randomUUID();
  const vaultKeyFile = request.vaultKeyFile === true;
  const install = async (): Promise<Ended> => {
    const checked = await checkInstall(host, platform, vaultKeyFile);
    if ('outcome' in checked) return checked;
    const { ready, ...build } = checked;
    const managerPaths = pathsFor(host, ready);
    const context: Install = {
      ...build,
      host,
      platform,
      managerPaths,
      ref: serviceRefFor(host, platform, ready),
      runtime: host.runtime(),
      vaultKeyFile,
      operationId,
      onProgress,
    };
    const locked = await withServiceLock(host, managerPaths, () =>
      installUnderLock(context),
    );
    return locked.kind === 'busy'
      ? ended('busy', 'busy', locked)
      : locked.value;
  };
  const { outcome, code, detail } = await install().catch(failedWith);
  return { reply: { operationId, kind: 'install', outcome, code }, detail };
}

function readSelection({
  host,
  runtime,
}: Install): Promise<ServiceVaultSelection> {
  return host.readVaultSelection({
    os: host.os,
    secureDataRoot: runtime.secureDataRoot,
  });
}

const isKeyFileSaved = (selection: ServiceVaultSelection): boolean =>
  selection.kind === 'selected' &&
  selection.choice === SERVICE_KEY_FILE_BACKEND;

async function finishRemovalFirst(
  context: Install,
  mark: ServiceMark,
  dataRoot: string | null,
  change: ServiceChangeRead,
): Promise<Ended | null> {
  const { host, platform, ref, managerPaths, onProgress } = context;
  if (change.kind !== 'read' || !isRemovalUnfinished(change)) return null;
  onProgress({ kind: 'finishing_removal' });
  const { reply, detail } = await removeServiceUnderLock({
    host,
    platform,
    ref,
    managerPaths,
    mark,
    dataRoot,
    operationId: change.record.operationId,
    keepTree: context.source.folder,
    onProgress,
  });
  return reply.outcome === 'removed'
    ? null
    : ended('failed', 'removal_unfinished', {
        kind: 'removal_unfinished',
        removal: detail,
      });
}

async function installUnderLock(context: Install): Promise<Ended> {
  const { host, platform, managerPaths, ref, runtime, onProgress } = context;
  const { version, buildVersion } = context;
  const { manager } = platform;
  const found = await readServiceMark(platform, ref);
  if (found.kind === 'unowned')
    return ended('not_ours', 'unowned', { kind: 'unowned', ref });
  const loaded = await manager.status(ref);
  await manager.assertOurs(ref, loaded);
  const selection = context.vaultKeyFile ? await readSelection(context) : null;
  if (selection?.kind === 'selected' && !isKeyFileSaved(selection))
    return ended('failed', 'vault_other_choice', {
      kind: 'vault_other_choice',
      secureDataRoot: runtime.secureDataRoot,
    });
  const dataRoot = serviceDataRoot(host, found, onProgress);
  const change: ServiceChangeRead =
    dataRoot === null
      ? { kind: 'none' }
      : await readServiceChange(dataRoot, ref);
  if (change.kind === 'unread')
    onProgress({ kind: 'record_problem', detail: change.detail });
  if (!loaded.enabled) {
    const unfinished = await finishRemovalFirst(
      context,
      found,
      dataRoot,
      change,
    );
    if (unfinished !== null) return unfinished;
  }
  const mark = await readServiceMark(platform, ref);
  if (mark.kind === 'owned' && !(await isRecordedAt(mark.record, managerPaths)))
    return ended('failed', 'installed_elsewhere', {
      kind: 'installed_elsewhere',
      root: mark.record.root ?? managerPaths.root,
      launcher: mark.record.launcher ?? managerPaths.launcher,
      paths: managerPaths,
    });
  const paths = await prepareServiceRoot(managerPaths, platform.folders);
  const left = await clearServiceLeftovers(paths, host.cliName);
  if (left.length > 0) onProgress({ kind: 'folders_left', left });
  const { current, lastGood } = await readServiceVersions(
    platform,
    paths,
    host.cliName,
    mark,
  );
  const neverServed =
    isInstallUnfinished(change) &&
    lastGood === null &&
    loaded.pid === 0 &&
    !loaded.mayStillRun;
  const plan = await planServiceTree({
    paths,
    cliName: host.cliName,
    buildVersion,
    version,
    current,
    registered: mark.kind === 'owned' && !neverServed,
  });
  if (plan.kind === 'other_version')
    return ended('other_version', 'other_version', plan);
  if (plan.kind === 'foreign') return ended('failed', 'foreign_folder', plan);
  await fs.mkdir(runtime.dataRoot, { recursive: true, mode: 0o700 });
  const record: ServiceChangeWriter = await beginServiceChange(
    runtime.dataRoot,
    ref,
    { id: context.operationId, kind: 'install' },
  );
  const result = await putInPlace(context, paths, record, {
    copy: plan.kind === 'copy',
    keyFileSaved: selection !== null && isKeyFileSaved(selection),
    isFirst: lastGood === null,
  }).catch(failedWith);
  await finishRecordedChange(record, [result.outcome, result.code], onProgress);
  return result;
}

async function putInPlace(
  context: Install,
  paths: ServicePaths,
  record: ServiceChangeWriter,
  {
    copy,
    keyFileSaved,
    isFirst,
  }: {
    readonly copy: boolean;
    readonly keyFileSaved: boolean;
    readonly isFirst: boolean;
  },
): Promise<Ended> {
  const { host, platform, ref, runtime, version, buildVersion } = context;
  const { layout, folders } = platform;
  if (copy)
    await copyServiceTree({
      paths,
      source: context.source,
      names: serviceMemberNames(host),
      buildVersion,
      version,
    });
  if (layout.program === 'current') await pointServiceCurrent(paths, version);
  const launcher = layout.commandLink
    ? await linkServiceLauncher(paths, folders)
    : null;
  await runtime.prepare(AbortSignal.timeout(PREPARE_TIMEOUT_MS));
  if (layout.stateFolder) await prepareServiceStateFolder(paths, folders);
  const startup = await platform.manager.readStartup(host.user);
  if (ref.folder !== null)
    await ensureServiceFolder(ref.folder, host.home, folders, 0o700);
  const facts: ServiceInstallFacts = {
    ref,
    paths,
    version,
    buildVersion,
    copied: copy,
    dataRoot: runtime.dataRoot,
    secureDataRoot: runtime.secureDataRoot,
    startup,
    launcher,
  };
  const started = await startAndWait(context, facts, record, {
    restart: false,
    keyFileSaved,
  });
  if ('outcome' in started) return started;
  if (isFirst) await recordServiceLastGood(platform, paths, version);
  return context.vaultKeyFile
    ? useKeyFile(context, started, record)
    : serving(started, await readSelection(context), { kind: 'not_requested' });
}

interface Started extends ServiceRegistered {
  readonly ready: Ready;
  readonly vault: ServiceVaultStatus;
}

async function startAndWait(
  context: Install,
  facts: ServiceInstallFacts,
  record: ServiceChangeWriter,
  how: { readonly restart: boolean; readonly keyFileSaved: boolean },
): Promise<Ended | Started> {
  const { host, platform, ref, runtime, onProgress } = context;
  const { keyFileSaved } = how;
  const start = await platform.manager.install(
    ref,
    serviceDefinitionText(platform, host, facts.paths, runtime, facts.version),
    {
      restart: how.restart,
      ...(record.staleStart !== undefined && {
        staleStart: record.staleStart,
      }),
      beforeChange: async () => {
        const { pid, start: running } = await platform.manager.status(ref);
        if (pid > 0) await record.markStale(running);
      },
    },
  );
  const registered = { facts, start, keyFileSaved };
  if (start.startRefused !== undefined)
    return ended('failed', 'start_refused', {
      ...registered,
      kind: 'start_refused',
      reason: start.startRefused,
    });
  const ports = {
    host,
    platform,
    runtime,
    onWaiting: (holder: ServiceDaemonHolder): void =>
      onProgress({ kind: 'waiting_for', holder }),
  };
  const mayWait = !context.vaultKeyFile || keyFileSaved;
  const outcome = await (mayWait ? waitForInstalledService : waitForService)(
    ports,
    ref,
    start.queuedAfter,
  );
  if (outcome.kind === 'waiting')
    return ended('installed_waiting', null, {
      ...registered,
      kind: 'waiting',
      holder: outcome.holder,
    });
  if (outcome.kind !== 'ready')
    return ended('failed', `start_${outcome.kind}`, {
      ...registered,
      kind: 'not_ready',
      outcome,
    });
  if (outcome.buildVersion !== facts.buildVersion)
    return ended('failed', 'other_build', {
      ...registered,
      kind: 'other_build',
      ready: outcome,
    });
  const { daemon: last, vault } = await runtime.probe();
  if (
    last.kind !== 'published' ||
    !last.reachable ||
    last.pid !== outcome.pid ||
    last.buildVersion !== outcome.buildVersion
  )
    return ended('failed', 'service_gone', {
      ...registered,
      kind: 'gone',
      ready: outcome,
      last,
    });
  return { ...registered, ready: outcome, vault };
}

function serving(
  started: Started,
  selection: ServiceVaultSelection,
  keyFile: ServiceKeyFileResult,
  waitedFor = started.ready.waitedFor,
): Ended {
  const detail: ServiceServingInstall = {
    ...started,
    kind: 'serving',
    waitedFor,
    selection,
    keyFile,
  };
  if (keyFile.kind !== 'not_requested' && keyFile.kind !== 'in_use')
    return ended('failed', `key_file_${keyFile.kind}`, detail);
  const { facts, start } = started;
  return ended(
    !facts.copied && start.start === 'running'
      ? 'already_installed'
      : 'installed',
    null,
    detail,
  );
}

async function useKeyFile(
  context: Install,
  first: Started,
  record: ServiceChangeWriter,
): Promise<Ended> {
  const { host, runtime, onProgress } = context;
  const selection = await readSelection(context);
  const verdict = keyFileVerdict(first.vault, selection);
  if (verdict.kind === 'refused') return serving(first, selection, verdict);
  let chosenNow = false;
  if (verdict.kind === 'select') {
    const written = await host.selectVault
      .selectKeyFile({
        os: host.os,
        secureDataRoot: runtime.secureDataRoot,
      })
      .catch((error: unknown) => ({
        kind: 'save_failed' as const,
        detail: errorDetail(error),
      }));
    if (written.kind !== 'written' && written.kind !== 'unchanged')
      return serving(first, selection, written);
    chosenNow = written.kind === 'written';
  }
  if (isServiceVaultOnKeyFile(first.vault))
    return serving(first, selection, { kind: 'in_use', chosenNow });
  onProgress({ kind: 'restarting_for_key_file' });
  const second = await startAndWait(context, first.facts, record, {
    restart: true,
    keyFileSaved: true,
  });
  if ('outcome' in second) return second;
  return serving(
    second,
    selection,
    isServiceVaultOnKeyFile(second.vault)
      ? { kind: 'in_use', chosenNow }
      : { kind: 'not_in_use' },
    [...first.ready.waitedFor, ...second.ready.waitedFor],
  );
}
