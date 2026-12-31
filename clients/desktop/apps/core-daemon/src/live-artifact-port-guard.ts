import { readlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  connectionHolders,
  listenerBelongsToEntry,
  loopbackOwnerLookupAvailable,
  platformProcessFacts,
  runSystemTool,
} from '@canopy/core-platform/loopback-listeners';
import type { LiveArtifactPortGuardDeps } from '@canopy/core-runtime/node/live-artifacts';
import type {
  DialedConnection,
  LoopbackListenerOwner,
} from '@canopy/core-runtime/node/loopback-tunnel';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { LiveArtifactHostQuestions } from './live-artifact-host-channel';

const DENIAL_CACHE_MS = 5_000;
const EXECUTABLE_TTL_MS = 10_000;

const linuxExecutable = (pid: number): Promise<string | null> =>
  readlink(`/proc/${String(pid)}/exe`).catch(() => null);

async function macExecutable(pid: number): Promise<string | null> {
  const result = await runSystemTool('/usr/sbin/lsof', [
    '-a',
    '-p',
    String(pid),
    '-d',
    'txt',
    '-Fn',
  ]);
  if (!result.ok) return null;
  const line = result.stdout.split('\n').find((entry) => entry.startsWith('n'));
  return line === undefined || line.length < 2 ? null : line.slice(1);
}

export function tasklistImageName(output: string, pid: number): string | null {
  for (const line of output.split(/\r?\n/)) {
    const fields = line.match(/"([^"]*)"/g)?.map((field) => field.slice(1, -1));
    if (fields === undefined || fields.length < 2) continue;
    const [image, id] = fields;
    if (id === String(pid) && image !== undefined && image !== '')
      return image.toLowerCase();
  }
  return null;
}

async function windowsExecutable(pid: number): Promise<string | null> {
  const tasklist = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'tasklist.exe',
  );
  const result = await runSystemTool(tasklist, [
    '/FI',
    `PID eq ${String(pid)}`,
    '/FO',
    'CSV',
    '/NH',
  ]);
  return result.ok ? tasklistImageName(result.stdout, pid) : null;
}

const EXECUTABLES: Readonly<
  Record<PlatformOperatingSystem, (pid: number) => Promise<string | null>>
> = {
  darwin: macExecutable,
  linux: linuxExecutable,
  win32: windowsExecutable,
};

function cachedExecutable(
  read: (pid: number) => Promise<string | null>,
): (pid: number) => Promise<string | null> {
  const cache = new Map<
    number,
    { at: number; value: Promise<string | null> }
  >();
  return (pid) => {
    const at = Date.now();
    if (cache.size > 512)
      for (const [entry, hit] of cache)
        if (at - hit.at >= EXECUTABLE_TTL_MS) cache.delete(entry);
    const hit = cache.get(pid);
    if (hit && at - hit.at < EXECUTABLE_TTL_MS) return hit.value;
    const value = read(pid);
    cache.set(pid, { at, value });
    void value.then((found) => {
      if (found === null && cache.get(pid)?.value === value) cache.delete(pid);
    });
    return value;
  };
}

export function createDaemonLiveArtifactPortGuard(options: {
  readonly questions: Pick<
    LiveArtifactHostQuestions,
    'portReserved' | 'listeners'
  >;
  readonly os: PlatformOperatingSystem;
  readonly holders?: typeof connectionHolders;
}): LiveArtifactPortGuardDeps {
  const holdersOf = options.holders ?? connectionHolders;
  const processes = platformProcessFacts();
  const deniedUntil = new Map<number, number>();
  const appPidsOf = new WeakMap<DialedConnection, ReadonlySet<number>>();

  const lookUp = async (
    connection: DialedConnection,
    signal?: AbortSignal,
  ): Promise<LoopbackListenerOwner> => {
    const { port } = connection;
    const facts = await options.questions.listeners(port, signal);
    if (facts.reserved) return 'canopy';
    if (!(await loopbackOwnerLookupAvailable())) return 'unavailable';
    const appPids = new Set([process.pid, ...facts.processIds]);
    appPidsOf.set(connection, appPids);
    const holders = await holdersOf(connection, appPids, signal);
    if (holders === null || holders.size === 0) return 'unknown';
    for (const pid of holders) if (appPids.has(pid)) return 'canopy';
    return 'other';
  };

  return {
    portReserved: (port, signal) =>
      options.questions.portReserved(port, signal),
    listenerOwner: async (connection, signal) => {
      const { port } = connection;
      const until = deniedUntil.get(port);
      if (until !== undefined) {
        if (until > Date.now()) return 'canopy';
        deniedUntil.delete(port);
      }
      const owner = await lookUp(connection, signal).catch(
        (): LoopbackListenerOwner => 'unknown',
      );
      if (owner === 'canopy')
        deniedUntil.set(port, Date.now() + DENIAL_CACHE_MS);
      return owner;
    },
    holders: (connection, signal) => holdersOf(connection, new Set(), signal),
    belongsToWorkspace: (connection, roots, holders, signal) => {
      const appPids = appPidsOf.get(connection);
      if (appPids === undefined) return Promise.resolve(false);
      return listenerBelongsToEntry(connection, roots, {
        processes,
        appPids,
        ...(signal === undefined ? {} : { signal }),
        holders: () => Promise.resolve(new Set(holders)),
      });
    },
    executable: cachedExecutable(async (pid) => {
      const file = await EXECUTABLES[options.os](pid);
      if (file === null) return null;
      if (processes === null) return file;
      const cwd = await processes.cwd(pid);
      return cwd === null ? null : `${file}\u0000${cwd}`;
    }),
    workspaceLookupAvailable: processes !== null,
  };
}
