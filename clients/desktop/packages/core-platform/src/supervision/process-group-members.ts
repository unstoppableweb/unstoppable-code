import type {
  PlatformOperatingSystem,
  PlatformProcessGroup,
  PlatformProcessGroupMember,
  PlatformSupervisionServices,
} from '@canopy/core-runtime';
import { NODE_SUPERVISION, type SupervisionOperations } from './shared';

const unverifiable = (reason: string): PlatformProcessGroup => ({
  state: 'unverifiable',
  reason,
});

const LINUX_TICKS_PER_SECOND = 100;

const ENVIRONMENT_READ_LIMIT = 1024 * 1024;

type RunMarker = NonNullable<PlatformProcessGroupMember['runMarker']>;

function linuxBootSeconds(stat: string): number | null {
  const match = /^btime (\d{1,12})$/m.exec(stat);
  return match ? Number(match[1]) : null;
}

export async function processStartedAtMs(
  startIdentity: string,
  ops: Pick<SupervisionOperations, 'readText'> = NODE_SUPERVISION,
  signal?: AbortSignal,
): Promise<number | null> {
  const darwin = /^darwin:v1:\d+:(\d{1,12})$/.exec(startIdentity);
  if (darwin) return Number(darwin[1]) * 1000;
  const linux = /^linux:v1:\d+:[\da-f-]+:(\d{1,20})$/.exec(startIdentity);
  if (!linux) return null;
  const boot = linuxBootSeconds(await ops.readText('/proc/stat', signal));
  if (boot === null) return null;
  return Math.floor(
    boot * 1000 + (Number(linux[1]) * 1000) / LINUX_TICKS_PER_SECOND,
  );
}

function linuxUid(status: string): number | null {
  const match = /^Uid:\s+(\d{1,10})\s/m.exec(status);
  return match ? Number(match[1]) : null;
}

export function createProcessGroupLister(
  os: PlatformOperatingSystem,
  ops: Pick<SupervisionOperations, 'readText' | 'run' | 'selfUid'>,
  readTable: PlatformSupervisionServices['readProcessTable'],
  identify: NonNullable<PlatformSupervisionServices['identifyProcess']>,
): PlatformSupervisionServices['listProcessGroup'] {
  if (os === 'win32') return undefined;
  const env = { LC_ALL: 'C' };
  const sameUser = async (
    pid: number,
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    if (ops.selfUid === undefined) return false;
    const uid =
      os === 'linux'
        ? linuxUid(await ops.readText(`/proc/${pid}/status`, signal))
        : Number(
            (
              await ops.run(
                '/bin/ps',
                ['-o', 'uid=', '-p', String(pid)],
                signal,
                env,
              )
            ).trim(),
          );
    return uid !== null && Number.isSafeInteger(uid) && uid === ops.selfUid;
  };
  const carries = async (
    pid: number,
    entry: string,
    signal: AbortSignal | undefined,
  ): Promise<RunMarker> => {
    try {
      if (!(await sameUser(pid, signal))) return 'unreadable';
      if (os === 'linux') {
        const text = await ops.readText(`/proc/${pid}/environ`, signal);
        if (text.length > ENVIRONMENT_READ_LIMIT) return 'unreadable';
        return text.split('\0').includes(entry) ? 'match' : 'absent';
      }
      const read = (args: string[]): Promise<string> =>
        ops.run(
          '/bin/ps',
          [...args, '-ww', '-o', 'command=', '-p', String(pid)],
          signal,
          env,
        );
      const command = (await read([])).replace(/\n$/, '');
      const text = (await read(['-E'])).replace(/\n$/, '');
      if (text.length > ENVIRONMENT_READ_LIMIT) return 'unreadable';
      if (command.length === 0 || !text.startsWith(command))
        return 'unreadable';
      const environment = text.slice(command.length);
      if (environment.length > 0 && !environment.startsWith(' '))
        return 'unreadable';
      return environment.split(' ').includes(entry) ? 'match' : 'absent';
    } catch {
      return 'unreadable';
    }
  };
  return async ({ processGroupId, runMarker, signal }) => {
    if (!Number.isSafeInteger(processGroupId) || processGroupId < 2)
      throw new Error('Invalid process group');
    const entry = runMarker && `${runMarker.name}=${runMarker.value}`;
    const table = await readTable({ signal });
    if (table.kind !== 'sampled') return unverifiable(table.reason);
    const members: PlatformProcessGroupMember[] = [];
    for (const row of table.rows.values()) {
      if (row.pgid !== processGroupId) continue;
      const found = await identify({ pid: row.pid, signal });
      if (found.state === 'absent') continue;
      if (found.state !== 'running') return unverifiable(found.reason);
      if (found.processGroupId !== processGroupId) continue;
      const started = await processStartedAtMs(
        found.startIdentity,
        ops,
        signal,
      ).catch(() => null);
      if (started === null)
        return unverifiable('a member’s start time is unreadable');
      let marker: RunMarker | undefined;
      if (entry !== undefined) {
        marker = await carries(row.pid, entry, signal);
        const again = await identify({ pid: row.pid, signal });
        if (
          again.state !== 'running' ||
          again.startIdentity !== found.startIdentity
        )
          marker = 'unreadable';
      }
      members.push({
        pid: row.pid,
        startIdentity: found.startIdentity,
        startedAtMs: started,
        command: row.command,
        ...(marker !== undefined && { runMarker: marker }),
      });
    }
    return {
      state: 'listed',
      members: members.sort((a, b) => a.pid - b.pid),
    };
  };
}
