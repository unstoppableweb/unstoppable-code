import { observeStoragePathSync } from '@canopy/core-platform/storage-path-observation';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  PlatformProcessInspection,
  PlatformSecureFileServices,
} from '@canopy/core-runtime';
import { ensureW5PrivateRuntimeDirectory } from '@canopy/core-platform/w5-process-file-lock';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  decodeMaintenanceRecord,
  decodeMemberRecord,
  encodeMaintenanceRecord,
  encodeMemberRecord,
  maintenanceOwnerLiveness,
  memberLiveness,
  W5_RECORD_MAX_BYTES,
  type W5HostKind,
  type W5MaintenanceRecord,
  type W5ProcessLiveness,
} from './records';

export { W5_START_MATCH_WINDOW_MS, type W5HostKind } from './records';

export type W5HostCohortRefusal =
  | 'maintenance-held'
  | 'runtime-unavailable'
  | 'cohort-unavailable'
  | 'maintenance-process'
  | 'unregistered-writer'
  | 'host-active'
  | 'cohort-ambiguous'
  | 'platform-unsupported';

const MESSAGES: Record<W5HostCohortRefusal, string> = {
  'maintenance-held':
    'Data maintenance is running. Try again when it finishes.',
  'runtime-unavailable':
    "The data folder's runtime folder isn't private or can't be created. Check that you own the data folder, then try again.",
  'cohort-unavailable':
    "This command can only read the data folder, so it can't make this change. Run it with write access to the data folder.",
  'maintenance-process': 'A maintenance process cannot register as a host.',
  'unregistered-writer':
    'A shared W5 write ran before this process registered its host.',
  'host-active': 'Another process is using the data folder.',
  'cohort-ambiguous':
    "Data maintenance couldn't confirm which processes use the data folder.",
  'platform-unsupported': 'Data maintenance is not available on this system.',
};

export class W5HostCohortRefusedError extends Error {
  constructor(
    readonly reason: W5HostCohortRefusal,
    readonly underlying?: unknown,
    readonly unwritable?: W5HostCohortUnwritable,
  ) {
    super(MESSAGES[reason]);
    this.name = 'W5HostCohortRefusedError';
  }
}

export interface W5HostCohortUnwritable {
  readonly path: string;
  readonly code: 'EACCES' | 'EPERM' | 'EROFS';
}

export type W5HostRegistration =
  | { readonly kind: 'registered' }
  | ({ readonly kind: 'read-only' } & W5HostCohortUnwritable);

export type W5ProcessInspector = (
  pid: number,
  signal?: AbortSignal,
) => Promise<PlatformProcessInspection>;

export interface W5HostRegistrationOptions {
  readonly inspect?: W5ProcessInspector;
  readonly retryDelaysMs?: readonly number[];
  readonly dataRoot: string;
  readonly hostKind: W5HostKind;
  readonly signal?: AbortSignal;
  readonly readOnlyWhenUnwritable?: boolean;
}

interface Membership {
  readonly root: string;
  readonly file: string | null;
}

const RECORD = 'w5-maintenance.json';
const MEMBER = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;
const TEMPORARY = /^\.[0-9a-f-]{36}\.([1-9]\d*)\.tmp$/;
const DEFAULT_RETRY_DELAYS_MS = [25, 100, 250];

const byRequested = new Map<string, Membership>();
const byCanonical = new Map<string, Membership>();
const registering = new Map<string, Promise<Membership>>();
const registeringCanonical = new Map<string, Promise<Membership>>();
const readOnlyRoots = new Set<string>();
let maintenanceHolds = 0;
const START_ESTIMATE_MS = Math.round(Date.now() - process.uptime() * 1000);

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function refuseCreate(error: unknown, path: string): never {
  if (error instanceof W5HostCohortRefusedError) throw error;
  const code = errorCode(error);
  throw new W5HostCohortRefusedError(
    'runtime-unavailable',
    error,
    code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
      ? { path, code }
      : undefined,
  );
}

function isWindows(): boolean {
  return hostOperatingSystem() === 'win32';
}

let hostInspector: Promise<W5ProcessInspector> | undefined;
function inspectorFor(
  inspect?: W5ProcessInspector,
): Promise<W5ProcessInspector> {
  if (inspect) return Promise.resolve(inspect);
  hostInspector ??= Promise.all([
    import('@canopy/core-platform/platform-services'),
    import('@canopy/core-platform/endpoints'),
  ]).then(([platform, { createPlatformEndpointServices }]) => {
    const services = platform.hostPlatformServices(
      createPlatformEndpointServices(platform.hostPlatformOperatingSystem()),
    );
    return (
      pid: number,
      signal?: AbortSignal,
    ): Promise<PlatformProcessInspection> =>
      services.supervision.inspectProcess({ pid, signal });
  });
  return hostInspector;
}

async function readRecord(path: string): Promise<string | null> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > W5_RECORD_MAX_BYTES) return '';
    return await readFile(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

async function publishExclusive(target: string, text: string): Promise<void> {
  const temporary = join(
    dirname(target),
    `.${randomUUID()}.${process.pid}.tmp`,
  );
  await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
  try {
    await link(temporary, target);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function inspectSafely(
  inspect: W5ProcessInspector,
  pid: number,
  signal?: AbortSignal,
): Promise<PlatformProcessInspection | null> {
  try {
    return await inspect(pid, signal);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

type MaintenanceState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly liveness: W5ProcessLiveness };

async function maintenanceLiveness(
  runtime: string,
  inspect: W5ProcessInspector | undefined,
  signal?: AbortSignal,
): Promise<MaintenanceState> {
  const text = await readRecord(join(runtime, RECORD));
  if (text === null) return { kind: 'absent' };
  const record = decodeMaintenanceRecord(text);
  if (!record) return { kind: 'present', liveness: 'unknown' };
  const inspection = await inspectSafely(
    await inspectorFor(inspect),
    record.pid,
    signal,
  );
  return {
    kind: 'present',
    liveness: inspection
      ? maintenanceOwnerLiveness(record, inspection)
      : 'unknown',
  };
}

async function ensureRuntimeDirectory(path: string): Promise<void> {
  try {
    await ensureW5PrivateRuntimeDirectory(path);
  } catch (error) {
    refuseCreate(error, path);
  }
}

async function prepareRuntime(
  root: string,
): Promise<{ runtime: string; hosts: string }> {
  const runtime = join(root, 'runtime');
  const hosts = join(runtime, 'hosts');
  await ensureRuntimeDirectory(runtime);
  await ensureRuntimeDirectory(hosts);
  return { runtime, hosts };
}

function isProcessAbsent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

async function pruneDepartedMembers(hosts: string): Promise<void> {
  for (const name of await readdir(hosts)) {
    const temporary = TEMPORARY.exec(name);
    if (temporary) {
      if (isProcessAbsent(Number(temporary[1])))
        await unlinkIfPresent(join(hosts, name));
      continue;
    }
    if (!MEMBER.test(name)) continue;
    const text = await readRecord(join(hosts, name));
    const record = text === null ? null : decodeMemberRecord(text);
    if (record && record.pid !== process.pid && isProcessAbsent(record.pid))
      await unlinkIfPresent(join(hosts, name));
  }
}

async function readMaintenanceLiveness(
  runtime: string,
  inspect: W5ProcessInspector | undefined,
  signal?: AbortSignal,
): Promise<MaintenanceState> {
  try {
    return await maintenanceLiveness(runtime, inspect, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new W5HostCohortRefusedError('runtime-unavailable', error);
  }
}

async function maintenanceClear(
  runtime: string,
  options: W5HostRegistrationOptions,
): Promise<boolean> {
  const state = await readMaintenanceLiveness(
    runtime,
    options.inspect,
    options.signal,
  );
  return state.kind === 'absent' || state.liveness === 'departed';
}

async function backOff(
  options: W5HostRegistrationOptions,
  attempt: number,
): Promise<void> {
  const wait = (options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS)[attempt];
  if (wait === undefined)
    throw new W5HostCohortRefusedError('maintenance-held');
  await delay(wait, undefined, { signal: options.signal });
}

async function admit(
  root: string,
  options: W5HostRegistrationOptions,
): Promise<Membership> {
  const paths = await prepareRuntime(root);
  const text = encodeMemberRecord({
    pid: process.pid,
    startEstimateMs: START_ESTIMATE_MS,
    hostKind: options.hostKind,
  });
  for (let attempt = 0; ; attempt += 1) {
    options.signal?.throwIfAborted();
    const file = join(paths.hosts, `${randomUUID()}.json`);
    await publishExclusive(file, text).catch((error: unknown) =>
      refuseCreate(error, paths.hosts),
    );
    let admitted = false;
    try {
      admitted = await maintenanceClear(paths.runtime, options);
    } finally {
      if (!admitted) await unlinkIfPresent(file).catch(() => undefined);
    }
    if (admitted) {
      const membership: Membership = { root, file };
      byCanonical.set(root, membership);
      void pruneDepartedMembers(paths.hosts).catch(() => undefined);
      return membership;
    }
    await backOff(options, attempt);
  }
}

async function register(
  requested: string,
  options: W5HostRegistrationOptions,
): Promise<Membership> {
  await mkdir(requested, { recursive: true, mode: 0o700 }).catch(
    (error: unknown) => refuseCreate(error, requested),
  );
  let root: string;
  try {
    root = observeStoragePathSync(requested).canonicalPath;
  } catch (error) {
    return refuseCreate(error, requested);
  }
  const existing = byCanonical.get(root);
  if (existing) return existing;
  let pending = registeringCanonical.get(root);
  if (!pending) {
    pending = admit(root, options).finally(() =>
      registeringCanonical.delete(root),
    );
    registeringCanonical.set(root, pending);
  }
  return pending;
}

async function continueReadOnly(
  requested: string,
  unwritable: W5HostCohortUnwritable,
  options: W5HostRegistrationOptions,
): Promise<W5HostRegistration> {
  const root = observeStoragePathSync(requested).canonicalPath;
  for (let attempt = 0; ; attempt += 1) {
    options.signal?.throwIfAborted();
    if (await maintenanceClear(join(root, 'runtime'), options)) break;
    await backOff(options, attempt);
  }
  readOnlyRoots.add(requested);
  readOnlyRoots.add(root);
  return { kind: 'read-only', ...unwritable };
}

export async function registerW5Host(
  options: W5HostRegistrationOptions,
): Promise<W5HostRegistration> {
  const requested = resolve(options.dataRoot);
  if (maintenanceHolds > 0)
    throw new W5HostCohortRefusedError('maintenance-process');
  if (isWindows()) {
    byRequested.set(requested, { root: requested, file: null });
    return { kind: 'registered' };
  }
  if (byRequested.has(requested)) return { kind: 'registered' };
  let pending = registering.get(requested);
  if (!pending) {
    pending = register(requested, options).finally(() =>
      registering.delete(requested),
    );
    registering.set(requested, pending);
  }
  try {
    byRequested.set(requested, await pending);
  } catch (error) {
    if (
      !options.readOnlyWhenUnwritable ||
      !(error instanceof W5HostCohortRefusedError) ||
      !error.unwritable
    )
      throw error;
    return continueReadOnly(requested, error.unwritable, options);
  }
  return { kind: 'registered' };
}

export async function ensureW5HostMembership(): Promise<void> {
  if (isWindows()) {
    if (maintenanceHolds > 0)
      throw new W5HostCohortRefusedError('maintenance-process');
    return;
  }
  const { getCanopyDataDir } = await import('../../canopy-paths');
  const requested = resolve(getCanopyDataDir());
  if (byRequested.has(requested)) return;
  const root = observeStoragePathSync(requested).canonicalPath;
  const canonical = byCanonical.get(root);
  if (canonical) {
    byRequested.set(requested, canonical);
    return;
  }
  if (readOnlyRoots.has(requested) || readOnlyRoots.has(root))
    throw new W5HostCohortRefusedError('cohort-unavailable');
  if (process.env.NODE_ENV === 'test')
    throw new W5HostCohortRefusedError('unregistered-writer');
  await registerW5Host({ dataRoot: requested, hostKind: 'lazy-writer' });
}

export function leaveW5HostCohortSync(): void {
  const memberships = Array.from(new Set(byCanonical.values()));
  byCanonical.clear();
  byRequested.clear();
  for (const { file } of memberships) {
    if (!file) continue;
    try {
      unlinkSync(file);
    } catch {}
  }
}

export interface W5MaintenanceExclusionOptions {
  readonly dataRoot: string;
  readonly inspect: W5ProcessInspector;
  readonly secureFiles: Pick<PlatformSecureFileServices, 'permissions'>;
  readonly owner: { readonly pid: number; readonly startIdentity: string };
  readonly offlineMigration?: () => Promise<void>;
  readonly signal?: AbortSignal;
  readonly allowCurrentHost?: boolean;
}

export interface W5MaintenanceExclusion {
  isHeld(): Promise<boolean>;
  release(): Promise<void>;
}

export async function listW5HostPeers(options: {
  readonly dataRoot: string;
  readonly inspect: W5ProcessInspector;
  readonly secureFiles: Pick<PlatformSecureFileServices, 'permissions'>;
  readonly signal?: AbortSignal;
}): Promise<readonly string[]> {
  const runtime = join(options.dataRoot, 'runtime');
  const hosts = join(runtime, 'hosts');
  let names: string[];
  try {
    names = await readdir(hosts);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw new W5HostCohortRefusedError('cohort-ambiguous', error);
  }
  for (const path of [runtime, hosts]) {
    if ((await realpath(path)) !== path || !(await lstat(path)).isDirectory())
      throw new W5HostCohortRefusedError('cohort-ambiguous');
    const permission = await options.secureFiles.permissions({
      path,
      kind: 'directory',
      mode: 'owner-only',
      action: 'verify',
    });
    if (permission.state !== 'private')
      throw new W5HostCohortRefusedError('cohort-ambiguous');
  }
  const peers: string[] = [];
  for (const name of names.filter((name) => !name.startsWith('.')).sort()) {
    const text = MEMBER.test(name) ? await readRecord(join(hosts, name)) : '';
    if (text === null) continue;
    const record = decodeMemberRecord(text);
    if (!record) {
      peers.push('unknown');
      continue;
    }
    if (record.pid === process.pid) continue;
    const inspected = await inspectSafely(
      options.inspect,
      record.pid,
      options.signal,
    );
    const liveness = inspected ? memberLiveness(record, inspected) : 'unknown';
    if (liveness === 'live') peers.push(record.hostKind);
    else if (liveness === 'unknown') peers.push('unknown');
  }
  return peers;
}

export async function inspectW5MaintenanceOwner(options: {
  readonly dataRoot: string;
  readonly inspect: W5ProcessInspector;
  readonly secureFiles: Pick<PlatformSecureFileServices, 'permissions'>;
}): Promise<boolean> {
  const runtime = join(options.dataRoot, 'runtime');
  try {
    const stat = await lstat(runtime);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (await realpath(runtime)) !== runtime
    )
      throw new W5HostCohortRefusedError('cohort-ambiguous');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
  if (
    (
      await options.secureFiles.permissions({
        path: runtime,
        kind: 'directory',
        mode: 'owner-only',
        action: 'verify',
      })
    ).state !== 'private'
  )
    throw new W5HostCohortRefusedError('cohort-ambiguous');
  const state = await maintenanceLiveness(runtime, options.inspect);
  return state.kind === 'present' && state.liveness !== 'departed';
}

async function publishMaintenanceRecord(
  runtime: string,
  text: string,
  inspect: W5ProcessInspector,
  signal?: AbortSignal,
): Promise<void> {
  const recordPath = join(runtime, RECORD);
  try {
    await publishExclusive(recordPath, text);
    return;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
  const existing = await maintenanceLiveness(runtime, inspect, signal);
  if (existing.kind === 'present' && existing.liveness !== 'departed')
    throw new W5HostCohortRefusedError('cohort-ambiguous');
  const temporary = join(runtime, `.${randomUUID()}.${process.pid}.tmp`);
  await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
  try {
    await rename(temporary, recordPath);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function anyMemberMayLive(
  hosts: string,
  options: W5MaintenanceExclusionOptions,
): Promise<boolean> {
  let entries: string[] = [];
  try {
    entries = await readdir(hosts);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  const listed = entries.filter((name) => !name.startsWith('.'));
  if (listed.length === 0) return false;
  const permission = await options.secureFiles.permissions({
    path: hosts,
    kind: 'directory',
    mode: 'owner-only',
    action: 'verify',
  });
  if (permission.state !== 'private')
    throw new W5HostCohortRefusedError('cohort-ambiguous');
  let blocked = false;
  for (const name of listed) {
    const path = join(hosts, name);
    const text = MEMBER.test(name) ? await readRecord(path) : '';
    if (text === null) continue;
    const record = decodeMemberRecord(text);
    if (record?.pid === process.pid && options.allowCurrentHost) continue;
    const inspection = record
      ? await inspectSafely(options.inspect, record.pid, options.signal)
      : null;
    if (
      record &&
      inspection &&
      memberLiveness(record, inspection) === 'departed'
    )
      await unlinkIfPresent(path);
    else blocked = true;
  }
  return blocked;
}

export async function acquireW5MaintenanceExclusion(
  options: W5MaintenanceExclusionOptions,
): Promise<W5MaintenanceExclusion> {
  if (isWindows() && !options.offlineMigration)
    throw new W5HostCohortRefusedError('platform-unsupported');
  await options.offlineMigration?.();
  const { dataRoot, owner, signal } = options;
  if (
    (byCanonical.has(dataRoot) && !options.allowCurrentHost) ||
    (isWindows() && byRequested.has(dataRoot) && !options.allowCurrentHost) ||
    registering.size > 0 ||
    readOnlyRoots.size > 0
  )
    throw new W5HostCohortRefusedError('host-active');
  const runtime = join(dataRoot, 'runtime');
  const recordPath = join(runtime, RECORD);
  const record: W5MaintenanceRecord = { ...owner, token: randomUUID() };
  async function names(): Promise<boolean> {
    const text = await readRecord(recordPath);
    const current = text === null ? null : decodeMaintenanceRecord(text);
    return (
      current?.token === record.token &&
      current.pid === record.pid &&
      current.startIdentity === record.startIdentity
    );
  }
  const isHeld = (): Promise<boolean> => names().catch(() => false);
  async function release(): Promise<void> {
    if (await names()) await unlink(recordPath);
  }

  maintenanceHolds += 1;
  try {
    await publishMaintenanceRecord(
      runtime,
      encodeMaintenanceRecord(record),
      options.inspect,
      signal,
    );
    await options.offlineMigration?.();
    if (await anyMemberMayLive(join(runtime, 'hosts'), options))
      throw new W5HostCohortRefusedError('host-active');
    if (!(await isHeld()))
      throw new W5HostCohortRefusedError('cohort-ambiguous');
  } catch (error) {
    await release().catch(() => undefined);
    maintenanceHolds -= 1;
    throw error;
  }
  let released = false;
  return {
    isHeld: async (): Promise<boolean> => !released && (await isHeld()),
    release: async (): Promise<void> => {
      if (released) return;
      await release();
      released = true;
      maintenanceHolds -= 1;
    },
  };
}
