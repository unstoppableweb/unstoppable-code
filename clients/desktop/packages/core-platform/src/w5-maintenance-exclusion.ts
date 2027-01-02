import { randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  PlatformProcessInspection,
  PlatformSecureFileServices,
} from '@canopy/core-runtime';
import { hostOperatingSystem } from './host-platform';
import {
  decodeMaintenanceRecord,
  decodeMemberRecord,
  encodeMaintenanceRecord,
  maintenanceOwnerLiveness,
  memberLiveness,
  W5_RECORD_MAX_BYTES,
  type W5MaintenanceRecord,
  type W5ProcessLiveness,
} from './w5-maintenance-records';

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

export type W5ProcessInspector = (
  pid: number,
  signal?: AbortSignal,
) => Promise<PlatformProcessInspection>;

const RECORD = 'w5-maintenance.json';

const MEMBER = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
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
    import('./platform-services'),
    import('./endpoints'),
  ]).then(([platform, endpoints]) => {
    const services = platform.hostPlatformServices(
      endpoints.createPlatformEndpointServices(
        platform.hostPlatformOperatingSystem(),
      ),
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

export interface W5MaintenanceExclusionOptions {
  readonly dataRoot: string;
  readonly inspect: W5ProcessInspector;
  readonly secureFiles: Pick<PlatformSecureFileServices, 'permissions'>;
  readonly owner: { readonly pid: number; readonly startIdentity: string };
  readonly offlineMigration?: () => Promise<void>;
  readonly windowsFence?: 'root-presence';
  readonly signal?: AbortSignal;
  readonly allowCurrentHost?: boolean;
}

export interface W5MaintenanceExclusion {
  isHeld(): Promise<boolean>;
  release(): Promise<void>;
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
  if (
    isWindows() &&
    !options.offlineMigration &&
    options.windowsFence !== 'root-presence'
  )
    throw new W5HostCohortRefusedError('platform-unsupported');
  await options.offlineMigration?.();
  const { dataRoot, owner, signal } = options;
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
    throw error;
  }
  let released = false;
  return {
    isHeld: async (): Promise<boolean> => !released && (await isHeld()),
    release: async (): Promise<void> => {
      if (released) return;
      await release();
      released = true;
    },
  };
}
