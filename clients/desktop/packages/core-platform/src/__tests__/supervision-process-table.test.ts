import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  PlatformProcessGroupMember,
  PlatformProcessTableRow,
} from '@canopy/core-runtime';
import { createSupervisionServices } from '../supervision';
import { createProcessGroupLister } from '../supervision/process-group-members';
import {
  createProcessTableReader,
  type ProcessTableOperations,
} from '../supervision/process-table';

const KIB = 1024;
const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });

const rows = async (
  read: ReturnType<typeof createProcessTableReader>,
): Promise<PlatformProcessTableRow[]> => {
  const table = await read();
  if (table.kind !== 'sampled') throw new Error(table.reason);
  return Array.from(table.rows.values());
};

function linux(
  files: Record<string, string>,
  operations: Partial<ProcessTableOperations> = {},
): ReturnType<typeof createProcessTableReader> {
  return createProcessTableReader('linux', {
    listDirectory: () => Promise.resolve(['100', '200', '300', 'self', 'sys']),
    readText: (path) =>
      path in files
        ? Promise.resolve(files[path] ?? '')
        : Promise.reject(missing),
    readBytes: () => {
      const auxv = new Uint8Array(48);
      auxv.set([33, 0, 0, 0, 0, 0, 0, 0, 1]);
      auxv.set([6, 0, 0, 0, 0, 0, 0, 0, 0, 64], 16);
      return Promise.resolve(auxv);
    },
    logicalCpuCount: () => 2,
    ...operations,
  });
}
const stat = (
  pid: number,
  name: string,
  cpu: [user: number, system: number],
  start = 5000,
  state = 'S',
): string =>
  `${pid} (${name}) ${state} 1 ${pid} 1 0 -1 0 0 0 0 0 ${cpu.join(' ')} 0 0 20 0 1 0 ${start} 1000 256 0 0 0\n`;

describe('the process table', () => {
  it('on Linux gives the name, memory and CPU used since the last read', async () => {
    let now = 1000;
    const files: Record<string, string> = {
      '/proc/100/stat': stat(100, 'canopy', [10, 0]),
      '/proc/100/cmdline': '/opt/Canopy/canopy\0--token=secret\0',
      '/proc/200/stat': stat(200, 'odd) (cmd', [500, 0], 10),
      '/proc/200/cmdline': '',
      '/proc/300/stat': stat(300, 'zombie', [0, 0], 1, 'Z'),
    };
    const read = linux(files, { now: () => now });
    const canopy = {
      pid: 100,
      ppid: 1,
      pgid: 100,
      cpuPercent: 0,
      memoryRssBytes: 256 * 16 * KIB,
      command: 'canopy',
    };
    const odd = { ...canopy, pid: 200, pgid: 200, command: 'odd)' };
    expect(await rows(read)).toEqual([canopy, odd]);
    files['/proc/100/stat'] = stat(100, 'canopy', [60, 50]);
    files['/proc/200/stat'] = stat(200, 'reused', [900, 0], 20);
    now = 3000;
    expect(await rows(read)).toEqual([
      { ...canopy, cpuPercent: 25 },
      { ...odd, command: 'reused' },
    ]);
  });

  it('on macOS keeps only the program name and skips unreadable lines', async () => {
    const read = createProcessTableReader('darwin', {
      run: () =>
        Promise.resolve(
          '200 100 200 400.0 128 /usr/local/bin/node --token secret\nbad row\n',
        ),
      logicalCpuCount: () => 8,
    });
    expect(await rows(read)).toEqual([
      {
        pid: 200,
        ppid: 100,
        pgid: 200,
        cpuPercent: 50,
        memoryRssBytes: 128 * KIB,
        command: 'node',
      },
    ]);
  });

  it('on Windows gives CPU used since the last read, within a time limit', async () => {
    let now = 1000;
    let CpuTime100ns = 100_000_000;
    const limits: unknown[] = [];
    const read = createProcessTableReader('win32', {
      run: (_file, _args, options) => {
        limits.push(options);
        return Promise.resolve(
          JSON.stringify({
            ProcessId: 200,
            ParentProcessId: 100,
            CpuTime100ns,
            WorkingSetSize: 128 * KIB,
            Name: 'node.exe',
            CommandLine: 'node.exe --token secret',
          }),
        );
      },
      logicalCpuCount: () => 4,
      now: () => now,
    });
    const node = {
      pid: 200,
      ppid: 100,
      pgid: 200,
      cpuPercent: 0,
      memoryRssBytes: 128 * KIB,
      command: 'node.exe',
    };
    expect(await rows(read)).toEqual([node]);
    CpuTime100ns += 40_000_000;
    now = 3000;
    expect(await rows(read)).toEqual([{ ...node, cpuPercent: 50 }]);
    expect(limits[0]).toEqual({ windowsHide: true, timeoutMs: 15_000 });
  });

  it('says when it cannot be read, and stops only for its caller', async () => {
    const run = (): Promise<string> => Promise.reject(missing);
    for (const [read, detail] of [
      [createProcessTableReader('darwin', { run }), ' (ENOENT)'],
      [
        createProcessTableReader('win32', { run: () => Promise.resolve('\n') }),
        '',
      ],
      [linux({}, { readBytes: () => Promise.reject(missing) }), ''],
    ] as const) {
      expect(await read()).toEqual({
        kind: 'unavailable',
        reason: `process table read failed${detail}`,
      });
      await expect(read({ signal: AbortSignal.abort('stop') })).rejects.toBe(
        'stop',
      );
    }
  });

  it.each([
    ['exit code 3', 'process.exit(3)', 60_000],
    ['stopped at the time limit', 'setInterval(() => {}, 1000)', 500],
  ])(
    'on Windows reports a failed read only as %s',
    async (detail, script, timeout) => {
      const read = createProcessTableReader('win32', {
        run: async () => {
          const { stdout } = await promisify(execFile)(
            process.execPath,
            ['-e', `console.error('private stderr'); ${script}`, 'private-arg'],
            { timeout },
          );
          return stdout;
        },
      });
      expect(await read()).toEqual({
        kind: 'unavailable',
        reason: `process table read failed (${detail})`,
      });
    },
  );

  const os = process.platform === 'linux' ? 'linux' : 'darwin';
  (process.platform === os ? it : it.skip)('reads this computer', async () => {
    const services = createSupervisionServices(os);
    const memoryRssBytes: unknown = expect.any(Number);
    expect(
      (await rows((options) => services.readProcessTable(options))).find(
        ({ pid }) => pid === process.pid,
      ),
    ).toMatchObject({
      ppid: process.ppid,
      memoryRssBytes,
    });
  });
});

describe('finding the processes a script run started', () => {
  const GROUP = 700;
  const runMarker = { name: 'CANOPY_SCRIPT_RUN_ID', value: 'run-1' };
  const SECRET = 'TOKEN=sk-live-do-not-leak';
  const OTHER_USER = 14;

  async function members(
    os: 'linux' | 'darwin',
    processes: Record<number, readonly [command: string, environment: string]>,
    request: object = { runMarker },
  ): Promise<readonly PlatformProcessGroupMember[]> {
    const of = (pid: number): readonly [string, string] =>
      processes[pid] ?? ['', ''];
    const uid = (pid: number): number => (pid === OTHER_USER ? 0 : 501);
    const list = createProcessGroupLister(
      os,
      {
        selfUid: 501,
        readText: (file) => {
          const pid = Number(file.split('/')[2]);
          return Promise.resolve(
            file === '/proc/stat'
              ? 'cpu 1\nbtime 1700000000\n'
              : file.endsWith('/status')
                ? `Name:\tsleep\nUid:\t${uid(pid)}\t501\t501\t501\n`
                : of(pid)[1],
          );
        },
        run: (_file, args) => {
          const pid = Number(args.at(-1));
          const [command, environment] = of(pid);
          return Promise.resolve(
            args.includes('uid=')
              ? ` ${uid(pid)}\n`
              : `${command}${args.includes('-E') ? ` ${environment}` : ''}\n`,
          );
        },
      },
      () =>
        Promise.resolve({
          kind: 'sampled',
          rows: new Map(
            Object.keys(processes).map((key) => [
              Number(key),
              {
                pid: Number(key),
                ppid: 1,
                pgid: GROUP,
                cpuPercent: 0,
                memoryRssBytes: 0,
                command: 'sleep',
              },
            ]),
          ),
        }),
      ({ pid }) =>
        Promise.resolve({
          state: 'running',
          startIdentity:
            os === 'darwin'
              ? `darwin:v1:${pid}:1700000001`
              : `linux:v1:${pid}:0b1d:100`,
          processGroupId: GROUP,
          executablePath: '/bin/sleep',
        }),
    );
    const found = await list?.({ processGroupId: GROUP, ...request });
    if (found?.state !== 'listed') throw new Error('Not listed');
    return found.members;
  }

  it.each([
    [
      'linux',
      {
        11: ['', `PATH=/bin\0CANOPY_SCRIPT_RUN_ID=run-1\0${SECRET}\0`],
        12: ['', 'PATH=/bin\0CANOPY_SCRIPT_RUN_ID=run-10\0'],
        13: ['', 'X=CANOPY_SCRIPT_RUN_ID=run-1\0'],
        14: ['', 'CANOPY_SCRIPT_RUN_ID=run-1\0'],
      },
    ],
    [
      'darwin',
      {
        11: ['node server.js', `CANOPY_SCRIPT_RUN_ID=run-1 ${SECRET}`],
        12: ['node CANOPY_SCRIPT_RUN_ID=run-1', 'PATH=/bin'],
        13: ['sh -c echo--CANOPY_SCRIPT_RUN_ID=run-1', 'PATH=/bin'],
        14: ['node', 'CANOPY_SCRIPT_RUN_ID=run-1'],
      },
    ],
  ] as const)(
    'on %s matches the exact run in its own environment, which it never returns',
    async (os, processes) => {
      const startIdentity: unknown = expect.any(String);
      const member = {
        startIdentity,
        startedAtMs: 1_700_000_001_000,
        command: 'sleep',
      };
      const expected = ['match', 'absent', 'absent', 'unreadable'].map(
        (marker, index) => ({ ...member, pid: 11 + index, runMarker: marker }),
      );
      expect(await members(os, processes)).toEqual(expected);
      expect(await members(os, processes, {})).toEqual(
        expected.map(({ pid }) => ({ ...member, pid })),
      );
    },
  );
});
