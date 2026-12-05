import { promisify } from 'node:util';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import v8 from 'node:v8';
import { linuxColdMembership } from '../internal-root-cold/linux-membership';
import { createLinuxColdPathMapper } from '../internal-root-cold/linux-mounts';
import {
  LinuxColdInspectionError,
  observeLinuxColdProcess,
  observeLinuxColdProcesses,
  type LinuxColdIO,
  type LinuxColdRefusal,
} from '../internal-root-cold/linux';
import type { NativeColdProcess } from '../internal-root-cold/types';
import {
  observeWindowsColdProcess,
  observeWindowsColdProcesses,
  parseWindowsColdObservation,
} from '../internal-root-cold/windows';

const helper = resolve(
  __dirname,
  '../../../..',
  process.platform === 'win32' && process.arch === 'arm64'
    ? '.cache/bin/win32-arm64/canopy-process-identity.exe'
    : '.cache/bin/win32-x64/canopy-process-identity.exe',
);
const boot = '01234567-0123-0123-0123-0123456789ab';
const stat = (pid: number, start = '9007199254740993'): string =>
  `${pid} (name with ) parens) S 1 ${Array(17).fill('0').join(' ')} ${start} 0\n`;
function fixture(): LinuxColdIO {
  return {
    pin: () => Promise.resolve({ dev: 2049n, ino: 1n, mountId: '10' }),
    entry: () =>
      Promise.resolve({
        dev: 2049n,
        ino: 2n,
        mode: 0o040700n,
        ctimeNs: 0n,
        mtimeNs: 0n,
      }),
    identity: () => Promise.resolve({ dev: 2049n, ino: 1n }),
    text: (file) =>
      Promise.resolve().then(() => {
        if (file === '/proc/self/mountinfo')
          return '10 0 8:1 / / rw - ext4 /dev/sda1 rw\n1 10 0:1 / /proc rw - proc proc rw\n';
        if (file === '/proc/sys/kernel/random/boot_id') return `${boot}\n`;
        const pid = /\/proc\/(\d+)/.exec(file)?.[1];
        if (file.endsWith('/stat')) return stat(Number(pid));
        if (file.endsWith('/status')) return 'Uid:\t1000\t1000\t1000\t1000\n';
        if (file.endsWith('/maps'))
          return '1000-2000 r--p 00000000 08:01 1 /some file with spaces\n3000-4000 rw-p 00000000 00:00 0 [anon: [v8] heap]\n';
        throw new Error(`Unexpected text ${file}`);
      }),
    list: (file) =>
      Promise.resolve().then(() => {
        if (file === '/proc') return [String(process.pid), '7', 'sys'];
        if (file.endsWith('/task')) return [file.split('/')[2] ?? ''];
        if (file.endsWith('/fd')) return ['0', '1'];
        throw new Error(`Unexpected list ${file}`);
      }),
    link: (file) =>
      Promise.resolve().then(() => {
        if (/\/ns\/(mnt|user|pid)$/.test(file))
          return `${file.slice(file.lastIndexOf('/') + 1)}:[123]`;
        if (file.endsWith('/root')) return '/';
        if (file.endsWith('/exe')) return '/usr/bin/node';
        if (file.endsWith('/cwd')) return '/unrelated';
        if (file.endsWith('/fd/0')) return '/affected/file';
        if (file.endsWith('/fd/1')) return 'socket:[123]';
        throw new Error(`Unexpected link ${file}`);
      }),
  };
}

async function expectLinuxRefusal(
  observation: Promise<readonly NativeColdProcess[]>,
  expected: Partial<LinuxColdRefusal>,
): Promise<LinuxColdRefusal> {
  try {
    await observation;
  } catch (error) {
    if (!(error instanceof LinuxColdInspectionError)) throw error;
    expect(error.name).toBe('LinuxColdInspectionError');
    expect(error.code).toBe('inspection-incomplete');
    const refusal = error.refusals.find((row) => row.pid === expected.pid);
    expect(refusal).toMatchObject(expected);
    if (!refusal) throw new Error(`Expected refusal for pid=${expected.pid}`);
    return refusal;
  }
  throw new Error('Expected incomplete Linux cold inspection');
}

it('observes a complete same-user snapshot without argv and preserves lossless Linux identity', async () => {
  const io = fixture();
  let mountReads = 0;
  const rows = await observeLinuxColdProcesses({
    uid: 1000,
    io: {
      ...io,
      text: async (file) => {
        if (file === '/proc/self/mountinfo') mountReads++;
        return io.text(file);
      },
    },
  });
  expect(mountReads).toBe(2);
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.pid === 7)).toMatchObject({
    parentPid: 1,
    startIdentity: `linux:v1:7:${boot}:9007199254740993`,
    executable: '/usr/bin/node',
  });
  expect(rows.find((row) => row.pid === 7)?.paths).toEqual(
    expect.arrayContaining(['/affected/file', '/some file with spaces']),
  );
});
it('admits only a corroborated Linux user-manager/PAM pair in a complete snapshot', async () => {
  for (const parent of [10, 1]) {
    const io = fixture();
    const observation = observeLinuxColdProcesses({
      uid: 1000,
      io: {
        ...io,
        list: async (file) =>
          file === '/proc' ? [String(process.pid), '10', '11'] : io.list(file),
        text: async (file) => {
          if (file === '/proc/10/stat')
            return stat(10).replace('(name with ) parens)', '(systemd)');
          if (file === '/proc/11/stat')
            return stat(11)
              .replace('(name with ) parens)', '((sd-pam))')
              .replace(' S 1 ', ` S ${parent} `);
          if (file.endsWith('/cgroup'))
            return '0::/user.slice/user-1000.slice/user@1000.service/init.scope\n';
          return io.text(file);
        },
        link: async (file) => {
          if (/^\/proc\/(10|11)\/task\/\d+\/ns\/mnt$/.test(file))
            throw Object.assign(new Error('denied'), {
              code: 'EACCES',
              path: file,
            });
          return io.link(file);
        },
      },
    });
    if (parent === 10)
      await expect(observation).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pid: 10,
            scope: 'linux-user-manager',
            executable: 'systemd',
          }),
          expect.objectContaining({
            pid: 11,
            scope: 'linux-user-manager',
            executable: '(sd-pam)',
            parentPid: 10,
          }),
        ]),
      );
    else await expectLinuxRefusal(observation, { pid: 11, comm: '(sd-pam)' });
  }
});
it('refuses incomplete Linux observations rather than dropping rows', async () => {
  for (const failure of [
    'hidepid',
    'missing-self',
    'permission',
    'malformed',
    'reuse',
    'fd-race',
    'thread-race',
    'namespace',
    'user-namespace',
    'pid-namespace',
    'namespace-race',
    'root-race',
    'principal-race',
    'new-process',
  ]) {
    const io = fixture();
    let stats = 0,
      statuses = 0,
      lists = 0,
      threads = 0,
      namespaces = 0,
      roots = 0;
    const altered: LinuxColdIO = {
      ...io,
      text: async (file) => {
        if (failure === 'hidepid' && file.endsWith('/mountinfo'))
          return '1 0 0:1 / /proc rw - proc proc rw,hidepid=2\n';
        if (file === '/proc/7/status' && failure === 'permission')
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        if (file === '/proc/7/stat') {
          stats++;
          if (failure === 'malformed') return 'bad stat';
          if (failure === 'reuse' && stats > 1)
            return stat(7, '9007199254740994');
        }
        if (
          file === '/proc/7/status' &&
          failure === 'principal-race' &&
          ++statuses > 2
        )
          return 'Uid:\t1001\t1001\t1001\t1001\n';
        return io.text(file);
      },
      link: async (file) => {
        if (failure === 'fd-race' && file.endsWith('/fd/0'))
          throw Object.assign(new Error('closed'), { code: 'ENOENT' });
        if (
          file === '/proc/7/task/7/ns/mnt' &&
          (failure === 'namespace' ||
            (failure === 'namespace-race' && ++namespaces > 1))
        )
          return 'mnt:[other]';
        if (
          (failure === 'user-namespace' && file === '/proc/7/task/7/ns/user') ||
          (failure === 'pid-namespace' && file === '/proc/7/task/7/ns/pid')
        )
          return 'namespace:[other]';
        if (
          failure === 'root-race' &&
          file === '/proc/7/task/7/root' &&
          ++roots > 1
        )
          return '/different-root';
        return io.link(file);
      },
      list: async (file) => {
        if (file === '/proc') {
          if (failure === 'missing-self') return ['7'];
          if (failure === 'new-process' && ++lists > 1)
            return [String(process.pid), '7', '8'];
        }
        if (
          file === '/proc/7/task' &&
          failure === 'thread-race' &&
          ++threads > 1
        )
          return ['7', '8'];
        return io.list(file);
      },
    };
    const observation = observeLinuxColdProcesses({ io: altered, uid: 1000 });
    if (
      [
        'namespace',
        'user-namespace',
        'pid-namespace',
        'namespace-race',
      ].includes(failure)
    ) {
      const namespace =
        failure === 'user-namespace'
          ? 'user'
          : failure === 'pid-namespace'
            ? 'pid'
            : 'mnt';
      await expectLinuxRefusal(observation, {
        pid: 7,
        reason: 'Process namespace cannot be inspected in host scope',
        differingNamespaces: [namespace],
      });
    } else if (failure === 'root-race') {
      await expectLinuxRefusal(observation, {
        pid: 7,
        reason: 'Process root cannot be inspected in host scope',
      });
    } else await expect(observation).rejects.toThrow();
  }
});

function assertProcessMappingReference(file: string): void {
  if (file.includes('/map_files/') && !/^\/proc\/\d+\/map_files\//.test(file))
    throw Object.assign(new Error(`ENOENT: open '${file}'`), {
      code: 'ENOENT',
      path: file,
    });
}
function privateMountFixture(scenario: string, affected: boolean): LinuxColdIO {
  const io = fixture();
  const baseMounts =
    '10 0 8:1 / / rw - ext4 /dev/sda1 rw\n1 10 0:1 / /proc rw - proc proc rw\n';
  const aliasSource = affected ? '/target' : '/elsewhere';
  const mounted = `${baseMounts}20 10 8:1 ${aliasSource} /alias rw - ext4 /dev/sda1 rw\n`;
  const file =
    scenario === 'identity-only'
      ? '/hardlink'
      : scenario === 'deleted'
        ? '/alias/gone (deleted)'
        : '/alias/database';
  const inode = scenario === 'deleted' ? 500n : affected ? 200n : 300n;
  return {
    ...io,
    pin: (name) => {
      assertProcessMappingReference(name);
      if (scenario === 'memfd-fd' && name.endsWith('/fd/0'))
        return Promise.resolve({ dev: 1n, ino: 500n, mountId: '0' });
      if (name.includes('/map_files/'))
        return Promise.resolve({ dev: 2049n, ino: 500n, mountId: '20' });
      const selected =
        scenario === 'cwd' ? '/cwd' : scenario === 'exe' ? '/exe' : '/fd/0';
      const usesAlias =
        ['fd', 'deleted', 'identity-only', 'cwd', 'exe'].includes(scenario) &&
        name.endsWith(selected);
      return Promise.resolve({
        dev: 2049n,
        ino: usesAlias ? inode : 1n,
        mountId: usesAlias && scenario !== 'identity-only' ? '20' : '10',
      });
    },
    entry: (file) =>
      Promise.resolve({
        dev: 2049n,
        ino: file === '/target' ? 100n : 200n,
        mode: file === '/target' ? 0o040700n : 0o100600n,
        ctimeNs: 0n,
        mtimeNs: 0n,
      }),
    list: async (file) => (file === '/target' ? ['database'] : io.list(file)),
    text: async (name) => {
      if (name.endsWith('/mountinfo'))
        return name === '/proc/self/mountinfo' ? baseMounts : mounted;
      if (name.endsWith('/maps')) {
        if (scenario === 'maps' || scenario === 'deleted-maps')
          return `1000-2000 r--p 00000000 08:01 ${scenario === 'deleted-maps' ? 500n : inode} /alias/${scenario === 'deleted-maps' ? 'gone (deleted)' : 'database'}\n`;
        if (scenario === 'anonymous')
          return '1000-2000 rw-p 00000000 00:00 0\n2000-3000 rw-p 00000000 00:00 0 [anon: [v8] heap]\n';
        if (scenario === 'named-shmem')
          return `1000-2000 rw-s 00000000 08:01 ${inode} [anon_shmem:fixture]\n`;
        if (scenario === 'memfd')
          return '1000-2000 rw-s 00000000 00:01 500 /memfd:fixture (deleted)\n';
        return '';
      }
      return io.text(name);
    },
    link: async (name) => {
      if (name === '/proc/7/task/7/ns/mnt') return 'mnt:[456]';
      if (scenario === 'memfd-fd' && name.endsWith('/fd/0'))
        return '/memfd:fixture (deleted)';
      if (name.endsWith('/fd/0'))
        return ['fd', 'deleted', 'identity-only'].includes(scenario)
          ? file
          : '/outside';
      if (name.endsWith('/cwd') && scenario === 'cwd') return file;
      if (name.endsWith('/exe') && scenario === 'exe') return file;
      return io.link(name);
    },
    identity: async (name) => {
      const selected =
        scenario === 'cwd' ? '/cwd' : scenario === 'exe' ? '/exe' : '/fd/0';
      if (
        (['fd', 'deleted', 'identity-only', 'cwd', 'exe'].includes(scenario) &&
          name.endsWith(selected)) ||
        name.endsWith(`/root${file.replace(/ \(deleted\)$/, '')}`)
      )
        return { dev: 2049n, ino: inode };
      return io.identity(name);
    },
  };
}
it.each([
  'cwd',
  'exe',
  'fd',
  'identity-only',
  'deleted',
  'maps',
  'deleted-maps',
  'named-shmem',
])(
  'inspects private mount %s references against complete target membership (fixture only)',
  async (scenario) => {
    for (const affected of [false, true]) {
      const observed = await observeLinuxColdProcess(
        7,
        privateMountFixture(scenario, affected),
        ['/target'],
      );
      expect(observed.linuxPrivateMountUse).toEqual({
        roots: ['/target'],
        affected,
      });
      expect(observed.paths).toEqual([]);
    }
  },
);
it.each(['anonymous', 'memfd', 'memfd-fd'])(
  'admits unrelated private mount %s mappings without privileged map_files access (fixture only)',
  async (scenario) => {
    const observed = await observeLinuxColdProcess(
      7,
      privateMountFixture(scenario, false),
      ['/target'],
    );
    expect(observed.linuxPrivateMountUse?.affected).toBe(false);
  },
);
function deniedDeletedMappingFixture(
  file = '/usr/lib/replaced.so (deleted)',
  inode = 500n,
): LinuxColdIO {
  const io = privateMountFixture('anonymous', false);
  return {
    ...io,
    text: async (name) => {
      if (name.endsWith('/mountinfo')) return io.text('/proc/self/mountinfo');
      if (name.endsWith('/maps'))
        return `1000-2000 r--p 00000000 08:01 ${inode} ${file}\n`;
      if (name.endsWith('/status'))
        return `${await io.text(name)}Dumpable:\t0\n`;
      if (name.endsWith('/cgroup'))
        return '0::/user.slice/user-1000.slice/user@1000.service/session.slice/pipewire-pulse.service\n';
      return io.text(name);
    },
    link: (name) =>
      name.includes('/map_files/') ? Promise.resolve(file) : io.link(name),
    pin: (name) =>
      name.includes('/map_files/')
        ? Promise.reject(
            Object.assign(new Error('map_files pin denied'), {
              code: 'EPERM',
              path: name,
            }),
          )
        : io.pin(name),
  };
}
it.each(['EPERM', 'EACCES'])(
  'admits a fully inspected same-user process with unrelated deleted maps despite %s pin denial (fixture only)',
  async (code) => {
    const io = deniedDeletedMappingFixture();
    const rows = await observeLinuxColdProcesses({
      uid: 1000,
      roots: ['/target'],
      io: {
        ...io,
        pin: (name) =>
          name.includes('/map_files/')
            ? Promise.reject(
                Object.assign(new Error('pin denied'), { code, path: name }),
              )
            : io.pin(name),
      },
    });
    expect(rows.find((row) => row.pid === 7)?.linuxPrivateMountUse).toEqual({
      roots: ['/target'],
      affected: false,
    });
  },
);
it.each([
  ['/target/removed (deleted)', 500n, 'under an affected tree'],
  [
    '/outside/hardlink (deleted)',
    200n,
    'collides with the affected-tree census',
  ],
] satisfies readonly (readonly [string, bigint, string])[])(
  'refuses denied deleted mapping %s that could belong to an affected tree (fixture only)',
  async (file, inode, reason) => {
    const refusal = await expectLinuxRefusal(
      observeLinuxColdProcesses({
        uid: 1000,
        roots: ['/target'],
        io: deniedDeletedMappingFixture(file, inode),
      }),
      { pid: 7, dumpable: '0' },
    );
    expect(refusal.reason).toContain(reason);
  },
);
it.each(['ext4', 'btrfs'])(
  'admits a disjoint deleted mapping at a root-name boundary on %s (fixture only)',
  async (filesystem) => {
    const io = deniedDeletedMappingFixture('/target-sibling/library (deleted)');
    const observed = await observeLinuxColdProcess(
      7,
      {
        ...io,
        text: async (name) =>
          name.endsWith('/mountinfo')
            ? (await io.text(name)).replace('ext4', filesystem)
            : io.text(name),
      },
      ['/target'],
    );
    expect(observed.linuxPrivateMountUse?.affected).toBe(false);
  },
);
it('names the process, denied evidence and safe next steps in a remaining Linux refusal', async () => {
  await expect(
    observeLinuxColdProcess(
      7,
      deniedDeletedMappingFixture('/target/removed (deleted)'),
      ['/target'],
    ),
  ).rejects.toThrow(
    /pid=7 .*comm=.*exe=.*reason=.*Deleted mapping cannot be ruled out.*path=.*target\/removed.*device=8:1 inode=500.*under an affected tree.*cgroup=.*If a separate application or service is named.*save work.*stopping its service normally.*Do not use sudo/,
  );
});
it('keeps mapping identity, ambiguity and process diagnostics together in a denied-pin refusal', async () => {
  const io = deniedDeletedMappingFixture('/outside/alias (deleted)', 200n);
  const refusal = await expectLinuxRefusal(
    observeLinuxColdProcesses({ uid: 1000, roots: ['/target'], io }),
    {
      pid: 7,
      comm: 'name with ) parens',
      executable: '/usr/bin/node',
      dumpable: '0',
      cgroup:
        '0::/user.slice/user-1000.slice/user@1000.service/session.slice/pipewire-pulse.service\n',
    },
  );
  expect(refusal.reason).toMatch(
    /Deleted mapping cannot be ruled out: path="\/outside\/alias" device=8:1 inode=200; superblock\/inode collides with the affected-tree census; map_files pin denied/,
  );
});
it.each(['cwd', 'root', 'fd/0', 'maps'])(
  'does not exempt a non-dumpable same-user process with unreadable %s evidence (fixture only)',
  async (denied) => {
    const io = deniedDeletedMappingFixture();
    const fail = (name: string): never => {
      throw Object.assign(new Error(`unreadable ${denied}`), {
        code: 'EACCES',
        path: name,
      });
    };
    await expectLinuxRefusal(
      observeLinuxColdProcesses({
        uid: 1000,
        roots: ['/target'],
        io: {
          ...io,
          pin: (name) =>
            name.endsWith(`/${denied}`) ? fail(name) : io.pin(name),
          link: (name) =>
            name.endsWith(`/${denied}`) ? fail(name) : io.link(name),
          text: (name) =>
            name.endsWith(`/${denied}`) ? fail(name) : io.text(name),
        },
      }),
      { pid: 7, dumpable: '0', reason: `unreadable ${denied}` },
    );
  },
);
it.each([
  'link-denied',
  'link-mismatch',
  'link-race',
  'maps-race',
  'mount-race',
  'host-mount-race',
  'private-mount',
  'unresolved-device',
  'escaped-name',
  'missing-map',
  'io-error',
])(
  'refuses ambiguous deleted-mapping fallback evidence: %s (fixture only)',
  async (failure) => {
    const io = deniedDeletedMappingFixture(
      failure === 'escaped-name'
        ? '/usr/lib/ambiguous\\012name (deleted)'
        : undefined,
    );
    let links = 0,
      maps = 0,
      mounts = 0,
      hostMounts = 0;
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...io,
          pin: (name) => {
            if (
              name.includes('/map_files/') &&
              ['missing-map', 'io-error'].includes(failure)
            )
              throw Object.assign(new Error('mapping unavailable'), {
                code: failure === 'missing-map' ? 'ENOENT' : 'EIO',
                path: name,
              });
            return io.pin(name);
          },
          link: (name) => {
            if (name.includes('/map_files/')) {
              if (failure === 'link-denied')
                throw Object.assign(new Error('readlink denied'), {
                  code: 'EACCES',
                  path: name,
                });
              if (
                failure === 'link-mismatch' ||
                (failure === 'link-race' && ++links > 1)
              )
                return Promise.resolve('/other.so (deleted)');
            }
            return io.link(name);
          },
          text: async (name) => {
            const value = await io.text(name);
            if (name.endsWith('/maps') && failure === 'unresolved-device')
              return value.replace('/usr/lib/replaced.so', '/proc/replaced.so');
            if (name.endsWith('/maps') && failure === 'maps-race' && ++maps > 1)
              return value.replace(' 500 ', ' 501 ');
            if (
              name === '/proc/self/mountinfo' &&
              failure === 'host-mount-race' &&
              ++hostMounts > 1
            )
              return `${value}20 10 8:1 /elsewhere /private rw - ext4 /dev/sda1 rw\n`;
            if (
              name.endsWith('/mountinfo') &&
              name !== '/proc/self/mountinfo' &&
              (failure === 'private-mount' ||
                (failure === 'mount-race' && ++mounts > 1))
            )
              return `${value}20 10 8:1 /elsewhere /private rw - ext4 /dev/sda1 rw\n`;
            return value;
          },
        },
        ['/target'],
      ),
    ).rejects.toMatchObject({ code: 'inspection-incomplete', pid: 7 });
  },
);
it.each(['ext4', 'btrfs'])(
  'refuses a denied deleted map covered by a same-device %s bind mount (fixture only)',
  async (filesystem) => {
    const io = deniedDeletedMappingFixture();
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...io,
          text: async (name) =>
            name.endsWith('/mountinfo')
              ? `${(await io.text(name)).replace('ext4', filesystem)}20 10 8:1 /target /usr/lib rw - ${filesystem} /dev/sda1 rw\n21 10 8:1 /unrelated /usr/lib rw - ${filesystem} /dev/sda1 rw\n`
              : io.text(name),
        },
        ['/target'],
      ),
    ).rejects.toMatchObject({ code: 'inspection-incomplete', pid: 7 });
  },
);

function btrfsMappingFixture(
  file: string,
  affected: boolean,
  inode = 200n,
): LinuxColdIO {
  const io = privateMountFixture('anonymous', false);
  const mounts =
    '10 0 8:1 /@ / rw - btrfs /dev/sda1 rw\n' +
    '1 10 0:1 / /proc rw - proc proc rw\n' +
    '20 10 8:1 /@home /target rw - btrfs /dev/sda1 rw\n';
  const dev = affected ? 42n : 43n;
  return {
    ...io,
    text: (name) =>
      name.endsWith('/mountinfo')
        ? Promise.resolve(mounts)
        : name.endsWith('/maps')
          ? Promise.resolve(`1000-2000 r--p 00000000 08:01 ${inode} ${file}\n`)
          : io.text(name),
    entry: async (name) => ({ ...(await io.entry(name)), dev: 42n }),
    identity: async (name) =>
      file.startsWith('/') && name.endsWith(`/root${file}`)
        ? { dev, ino: inode }
        : { ...(await io.identity(name)), dev: 43n },
    pin: async (name) => {
      assertProcessMappingReference(name);
      if (!name.includes('/map_files/'))
        return { ...(await io.pin(name)), dev: 43n };
      return {
        dev,
        ino: inode,
        mountId: file.startsWith('/target/') ? '20' : '10',
      };
    },
  };
}
it.each(
  ['deleted-ext4', 'deleted-btrfs', 'collision-btrfs'].flatMap((scenario) =>
    [
      { raw: '00400000-00452000', canonical: '400000-452000' },
      { raw: '00001000-00002000', canonical: '1000-2000' },
      { raw: '00000000-00001000', canonical: '0-1000' },
      {
        raw: '7fffffff0000-7fffffff1000',
        canonical: '7fffffff0000-7fffffff1000',
      },
    ].map((address) => ({ scenario, ...address })),
  ),
)(
  'pins padded low mappings by the kernel map_files name ($scenario, $raw, fixture only)',
  async ({ scenario, raw, canonical }) => {
    const io =
      scenario === 'deleted-ext4'
        ? privateMountFixture('deleted-maps', false)
        : btrfsMappingFixture(
            `/usr/lib/unrelated.so${scenario === 'deleted-btrfs' ? ' (deleted)' : ''}`,
            false,
          );
    const pins: string[] = [];
    const observed = await observeLinuxColdProcess(
      7,
      {
        ...io,
        text: async (file) => {
          const text = await io.text(file);
          return file.endsWith('/maps') ? text.replace('1000-2000', raw) : text;
        },
        pin: (file) => {
          if (file.includes('/map_files/')) {
            pins.push(file);
            if (file !== `/proc/7/map_files/${canonical}`)
              return Promise.reject(
                Object.assign(new Error('noncanonical map_files address'), {
                  code: 'ENOENT',
                  path: file,
                }),
              );
          }
          return io.pin(file);
        },
      },
      ['/target'],
    );
    expect(observed.linuxPrivateMountUse).toEqual({
      roots: ['/target'],
      affected: false,
    });
    expect(pins).toEqual([
      `/proc/7/map_files/${canonical}`,
      `/proc/7/map_files/${canonical}`,
    ]);
  },
);
it.each(
  ['deleted-ext4', 'deleted-btrfs', 'collision-btrfs'].flatMap((scenario) =>
    [7, 8].flatMap((tid) =>
      [
        { access: 'readable', code: null, failAt: 0 },
        ...['EPERM', 'EACCES', 'ENOENT', 'ESRCH'].flatMap((code) =>
          [1, 2].map((failAt) => ({
            access: `${code} at pin ${failAt}`,
            code,
            failAt,
          })),
        ),
      ].map((failure) => ({ scenario, tid, ...failure })),
    ),
  ),
)(
  'uses process-level map_files for $scenario on thread $tid with $access access (fixture only)',
  async ({ scenario, tid, code, failAt }) => {
    const io =
      scenario === 'deleted-ext4'
        ? privateMountFixture('deleted-maps', false)
        : btrfsMappingFixture(
            `/usr/lib/unrelated.so${scenario === 'deleted-btrfs' ? ' (deleted)' : ''}`,
            false,
          );
    const pins: string[] = [];
    const reference = '/proc/7/map_files/1000-2000';
    let mappingThread = 7;
    let selectedThreadPins = 0;
    let enumerations = 0;
    const observation = observeLinuxColdProcesses({
      uid: 1000,
      roots: ['/target'],
      io: {
        ...io,
        list: (file) => {
          if (file === '/proc') enumerations++;
          return file === '/proc/7/task'
            ? Promise.resolve(tid === 7 ? ['7'] : ['7', '8'])
            : io.list(file);
        },
        text: (file) => {
          if (file === '/proc/7/task/8/stat') return Promise.resolve(stat(8));
          // Threads share mappings; fail only while inspecting the selected thread.
          if (file === '/proc/7/task/7/maps') mappingThread = 7;
          if (file === '/proc/7/task/8/maps') mappingThread = 8;
          return io.text(file);
        },
        link: (file) => io.link(file.replace('/task/8/', '/task/7/')),
        pin: (file) => {
          assertProcessMappingReference(file);
          if (file.includes('/map_files/')) {
            pins.push(file);
            if (
              mappingThread === tid &&
              ++selectedThreadPins === failAt &&
              code !== null
            )
              return Promise.reject(
                Object.assign(new Error(`${code}: open '${file}'`), {
                  code,
                  path: file,
                }),
              );
          }
          return io.pin(file);
        },
      },
    });
    if (code !== null) {
      const pinFailure = `${code}: open '${reference}'`;
      const deniedDeletedMapping =
        failAt === 1 &&
        (code === 'EPERM' || code === 'EACCES') &&
        scenario !== 'collision-btrfs';
      const mappingFailure =
        scenario === 'deleted-ext4'
          ? 'path="/alias/gone" device=8:1 inode=500; process and observer mount tables differ'
          : 'path="/usr/lib/unrelated.so" device=8:1 inode=200; superblock/inode collides with the affected-tree census';
      const refusal = await expectLinuxRefusal(observation, {
        pid: 7,
        reason: deniedDeletedMapping
          ? `Deleted mapping cannot be ruled out: ${mappingFailure}; map_files pin denied (${pinFailure})`
          : pinFailure,
      });
      if (deniedDeletedMapping)
        expect(refusal.cause).toMatchObject({
          cause: { code, path: reference, message: pinFailure },
        });
      expect(selectedThreadPins).toBe(failAt);
    } else
      expect((await observation).find((row) => row.pid === 7)).toMatchObject({
        linuxPrivateMountUse: { roots: ['/target'], affected: false },
      });
    const pinCount = (tid === 8 ? 2 : 0) + (code === null ? 2 : failAt);
    expect(pins).toEqual(Array.from({ length: pinCount }, () => reference));
    expect(enumerations).toBe(2);
  },
);
it.each(['shared', 'private'])(
  'disambiguates cross-subvolume btrfs mapping inode collisions in %s roots-bound inspection (fixture only)',
  async (namespace) => {
    for (const [file, affected] of [
      ['/usr/lib/unrelated.so', false],
      ['/target/database', true],
      ['/hardlink', true],
      ['/usr/lib/unrelated.so (deleted)', false],
      ['/target/database (deleted)', true],
      ['/hardlink (deleted)', true],
      ['', true],
      ['[anon_shmem:fixture]', true],
    ] satisfies readonly (readonly [string, boolean])[]) {
      const io = btrfsMappingFixture(file, affected);
      const observed = await observeLinuxColdProcess(
        7,
        {
          ...io,
          link: (name) =>
            namespace === 'shared' && name === '/proc/7/task/7/ns/mnt'
              ? Promise.resolve('mnt:[123]')
              : io.link(name),
        },
        ['/target'],
      );
      // Pathless collisions remain ambiguous and must conservatively refuse.
      expect({ file, use: observed.linuxPrivateMountUse }).toEqual({
        file,
        use: { roots: ['/target'], affected },
      });
    }
  },
);
it.each([200n, 201n])(
  'requires readable map_files only for a btrfs inode collision (inode=%s, fixture only)',
  async (inode) => {
    const io = btrfsMappingFixture('/usr/lib/unrelated.so', false, inode);
    const observation = observeLinuxColdProcesses({
      uid: 1000,
      roots: ['/target'],
      io: {
        ...io,
        pin: (name) =>
          name.includes('/map_files/')
            ? Promise.reject(
                Object.assign(new Error('map_files collision pin denied'), {
                  code: 'EPERM',
                  path: name,
                }),
              )
            : io.pin(name),
      },
    });
    if (inode === 200n)
      await expectLinuxRefusal(observation, {
        pid: 7,
        reason: 'map_files collision pin denied',
      });
    else
      expect((await observation).find((row) => row.pid === 7)).toMatchObject({
        linuxPrivateMountUse: { roots: ['/target'], affected: false },
      });
  },
);
it('detects an affected btrfs hardlink mapping hidden by a colliding subvolume pathname (fixture only)', async () => {
  const io = btrfsMappingFixture('/usr/lib/unrelated.so', false);
  const observed = await observeLinuxColdProcess(
    7,
    {
      ...io,
      pin: async (name) => ({
        ...(await io.pin(name)),
        ...(name.includes('/map_files/') ? { dev: 42n } : {}),
      }),
    },
    ['/target'],
  );
  expect(observed.linuxPrivateMountUse).toEqual({
    roots: ['/target'],
    affected: true,
  });
});
it.each(
  ['live', 'deleted'].flatMap((kind) =>
    ['device', 'inode', 'mount', 'unreadable'].map((change) => ({
      kind,
      change,
    })),
  ),
)(
  'refuses a $kind btrfs map_files pin with a changed $change even when maps bytes are stable (fixture only)',
  async ({ kind, change }) => {
    const io = btrfsMappingFixture(
      `/usr/lib/unrelated.so${kind === 'deleted' ? ' (deleted)' : ''}`,
      false,
    );
    let pins = 0;
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...io,
          pin: async (name) => {
            const identity = await io.pin(name);
            if (!name.includes('/map_files/') || ++pins === 1) return identity;
            if (change === 'unreadable')
              throw Object.assign(new Error('map_files recheck denied'), {
                code: 'EPERM',
                path: name,
              });
            return {
              ...identity,
              ...(change === 'device' ? { dev: 42n } : {}),
              ...(change === 'inode' ? { ino: 201n } : {}),
              ...(change === 'mount' ? { mountId: '20' } : {}),
            };
          },
        },
        ['/target'],
      ),
    ).rejects.toMatchObject({
      code: 'inspection-incomplete',
      pid: 7,
      refusals: [
        expect.objectContaining({
          pid: 7,
          reason:
            change === 'unreadable'
              ? 'map_files recheck denied'
              : 'Proc mapping reference changed',
        }),
      ],
    });
  },
);
it.each(
  ['live', 'deleted'].flatMap((kind) =>
    ['denied', 'inode-race', 'mount-race', 'detached-mount'].map((failure) => ({
      kind,
      failure,
    })),
  ),
)(
  'refuses a $failure $kind btrfs mapping despite a disjoint pathname (fixture only)',
  async ({ kind, failure }) => {
    const io = btrfsMappingFixture(
      `/usr/lib/unrelated.so${kind === 'deleted' ? ' (deleted)' : ''}`,
      false,
    );
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...io,
          pin: async (name) => {
            if (!name.includes('/map_files/')) return io.pin(name);
            if (failure === 'denied')
              throw Object.assign(new Error('map_files denied'), {
                code: 'EPERM',
                path: name,
              });
            return {
              ...(await io.pin(name)),
              ...(failure === 'inode-race'
                ? { ino: 201n }
                : { mountId: failure === 'detached-mount' ? '999' : '1' }),
            };
          },
        },
        ['/target'],
      ),
    ).rejects.toMatchObject({ code: 'inspection-incomplete', pid: 7 });
  },
);
it.each(
  ['shared', 'private'].flatMap((namespace) =>
    ['/dmabuf:', '/run/systemd/inhibit/866.ref'].map((target) => ({
      namespace,
      target,
    })),
  ),
)(
  'admits a disjoint unlisted reference mount for $target in a $namespace namespace (fixture only)',
  async ({ namespace, target }) => {
    const io = privateMountFixture('anonymous', false);
    const pins: string[] = [];
    const observed = await observeLinuxColdProcess(
      7,
      {
        ...io,
        link: (file) =>
          file.endsWith('/fd/0')
            ? Promise.resolve(target)
            : namespace === 'shared' && file === '/proc/7/task/7/ns/mnt'
              ? Promise.resolve('mnt:[123]')
              : io.link(file),
        text: (file) =>
          namespace === 'shared' && file.endsWith('/mountinfo')
            ? io.text('/proc/self/mountinfo')
            : io.text(file),
        pin: (file) => {
          if (!file.endsWith('/fd/0')) return io.pin(file);
          pins.push(file);
          return Promise.resolve({
            dev: 55n,
            ino: 500n,
            mountId: target === '/dmabuf:' ? '14' : '571',
          });
        },
        identity: (file) =>
          file.endsWith(target)
            ? Promise.reject(new Error('No observer-visible pathname'))
            : io.identity(file),
      },
      ['/target'],
    );
    expect(observed.linuxPrivateMountUse).toEqual({
      roots: ['/target'],
      affected: false,
    });
    expect(pins).toEqual(['/proc/7/task/7/fd/0', '/proc/7/task/7/fd/0']);
  },
);
it.each(['same-device', 'affected-object', 'denied', 'missing'])(
  'refuses an unlisted reference mount with %s evidence (fixture only)',
  async (failure) => {
    const io = privateMountFixture('anonymous', false);
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...io,
          link: (file) =>
            file.endsWith('/fd/0')
              ? Promise.resolve('/run/systemd/inhibit/866.ref')
              : io.link(file),
          pin: (file) => {
            if (!file.endsWith('/fd/0')) return io.pin(file);
            if (failure === 'denied' || failure === 'missing')
              return Promise.reject(
                Object.assign(new Error('Reference stat unavailable'), {
                  code: failure === 'denied' ? 'EPERM' : 'ENOENT',
                  path: file,
                }),
              );
            return Promise.resolve({
              dev: 2049n,
              ino: failure === 'affected-object' ? 200n : 500n,
              mountId: '571',
            });
          },
        },
        ['/target'],
      ),
    ).rejects.toMatchObject({ code: 'inspection-incomplete', pid: 7 });
  },
);
it.each(['secondary-root', 'descendant', 'absent-root'])(
  'includes the %s device before judging an unlisted reference mount (fixture only)',
  async (scope) => {
    const io = privateMountFixture('anonymous', false);
    const mount = scope === 'descendant' ? '/target/nested' : '/other';
    const root = scope === 'absent-root' ? '/other/missing' : mount;
    const observation = observeLinuxColdProcess(
      7,
      {
        ...io,
        text: async (file) => {
          const contents = await io.text(file);
          return file.endsWith('/mountinfo')
            ? `${contents}40 10 0:55 / ${mount} rw - tmpfs tmpfs rw\n`
            : contents;
        },
        list: (file) =>
          file === mount
            ? Promise.resolve([])
            : file === '/target' && scope === 'descendant'
              ? Promise.resolve(['nested'])
              : io.list(file),
        entry: (file) => {
          if (file === root && scope === 'absent-root')
            return Promise.reject(
              Object.assign(new Error('Root absent'), { code: 'ENOENT' }),
            );
          return file === mount
            ? Promise.resolve({
                dev: 55n,
                ino: 300n,
                mode: 0o040700n,
                ctimeNs: 0n,
                mtimeNs: 0n,
              })
            : io.entry(file);
        },
        link: (file) =>
          file.endsWith('/fd/0') ? Promise.resolve('/dmabuf:') : io.link(file),
        pin: (file) =>
          file.endsWith('/fd/0')
            ? Promise.resolve({ dev: 55n, ino: 500n, mountId: '571' })
            : io.pin(file),
      },
      scope === 'descendant' ? ['/target'] : ['/target', root],
    );
    await expect(observation).rejects.toMatchObject({
      code: 'inspection-incomplete',
      pid: 7,
    });
    await expect(observation).rejects.toThrow(
      'Unresolved Linux reference mount',
    );
  },
);
it.each(['device', 'inode', 'mount', 'link', 'unreadable'])(
  'refuses an admitted unlisted reference mount when its %s changes (fixture only)',
  async (change) => {
    const io = privateMountFixture('anonymous', false);
    let pins = 0;
    let links = 0;
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...io,
          link: (file) => {
            if (!file.endsWith('/fd/0')) return io.link(file);
            return Promise.resolve(
              change === 'link' && ++links > 1 ? '/changed' : '/dmabuf:',
            );
          },
          pin: (file) => {
            if (!file.endsWith('/fd/0')) return io.pin(file);
            const recheck = ++pins > 1;
            if (recheck && change === 'unreadable')
              return Promise.reject(new Error('Reference recheck denied'));
            return Promise.resolve({
              dev: recheck && change === 'device' ? 56n : 55n,
              ino: recheck && change === 'inode' ? 501n : 500n,
              mountId: recheck && change === 'mount' ? '572' : '571',
            });
          },
        },
        ['/target'],
      ),
    ).rejects.toMatchObject({
      code: 'inspection-incomplete',
      pid: 7,
      refusals: [
        expect.objectContaining({
          reason:
            change === 'unreadable'
              ? 'Reference recheck denied'
              : change === 'link'
                ? 'Proc reference changed'
                : 'Proc reference identity changed',
        }),
      ],
    });
  },
);
it.each(['shared', 'private'])(
  'admits disjoint non-deleted mappings without a filesystem pathname in a %s namespace (fixture only)',
  async (namespace) => {
    const io = privateMountFixture('anonymous', false);
    const observed = await observeLinuxColdProcess(
      7,
      {
        ...io,
        link: (file) =>
          namespace === 'shared' && file === '/proc/7/task/7/ns/mnt'
            ? Promise.resolve('mnt:[123]')
            : io.link(file),
        text: (file) =>
          file.endsWith('/maps')
            ? Promise.resolve('1000-2000 rw-s 00000000 00:37 500 /dmabuf:\n')
            : namespace === 'shared' && file.endsWith('/mountinfo')
              ? io.text('/proc/self/mountinfo')
              : io.text(file),
        identity: (file) =>
          file.endsWith('/root/dmabuf:')
            ? Promise.reject(
                Object.assign(new Error('No pathname'), {
                  code: 'ENOENT',
                  path: file,
                }),
              )
            : io.identity(file),
      },
      ['/target'],
    );
    expect(observed.linuxPrivateMountUse).toEqual({
      roots: ['/target'],
      affected: false,
    });
  },
);
it.each([
  ['08:01', 'ENOENT'],
  ['00:37', 'EACCES'],
  ['00:37', 'EPERM'],
])(
  'refuses an unresolved non-deleted mapping on %s with %s pathname evidence (fixture only)',
  async (device, code) => {
    const io = privateMountFixture('anonymous', false);
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...io,
          text: (file) =>
            file.endsWith('/maps')
              ? Promise.resolve(
                  `1000-2000 rw-s 00000000 ${device} 500 /dmabuf:\n`,
                )
              : io.text(file),
          identity: (file) =>
            file.endsWith('/root/dmabuf:')
              ? Promise.reject(
                  Object.assign(new Error('No pathname'), { code, path: file }),
                )
              : io.identity(file),
        },
        ['/target'],
      ),
    ).rejects.toMatchObject({ code: 'inspection-incomplete', pid: 7 });
  },
);
it('refuses missing non-deleted btrfs mappings on the affected superblock despite different stat devices (fixture only)', async () => {
  const io = privateMountFixture('anonymous', false);
  await expect(
    observeLinuxColdProcess(
      7,
      {
        ...io,
        text: async (file) => {
          if (file.endsWith('/maps'))
            return '1000-2000 rw-s 00000000 08:01 500 /dmabuf:\n';
          const contents = await io.text(file);
          return file.endsWith('/mountinfo')
            ? contents.replaceAll(' - ext4 ', ' - btrfs ')
            : contents;
        },
        entry: async (file) => ({ ...(await io.entry(file)), dev: 55n }),
        identity: (file) =>
          file.endsWith('/root/dmabuf:')
            ? Promise.reject(
                Object.assign(new Error('No pathname'), {
                  code: 'ENOENT',
                  path: file,
                }),
              )
            : io.identity(file),
      },
      ['/target'],
    ),
  ).rejects.toMatchObject({ code: 'inspection-incomplete', pid: 7 });
});
it('rechecks disjoint non-deleted mappings after admitting a missing pathname (fixture only)', async () => {
  const io = privateMountFixture('anonymous', false);
  let reads = 0;
  await expect(
    observeLinuxColdProcess(
      7,
      {
        ...io,
        text: (file) =>
          file.endsWith('/maps')
            ? Promise.resolve(
                `1000-2000 rw-s 00000000 00:37 ${++reads === 1 ? '500' : '501'} /dmabuf:\n`,
              )
            : io.text(file),
        identity: (file) =>
          file.endsWith('/root/dmabuf:')
            ? Promise.reject(
                Object.assign(new Error('No pathname'), {
                  code: 'ENOENT',
                  path: file,
                }),
              )
            : io.identity(file),
      },
      ['/target'],
    ),
  ).rejects.toMatchObject({
    code: 'inspection-incomplete',
    pid: 7,
    refusals: [expect.objectContaining({ reason: 'Proc mappings changed' })],
  });
});
it.each(['shared', 'private'])(
  'admits disjoint memfd descriptors and mappings in a %s mount namespace',
  async (namespace) => {
    for (const mountId of ['0', '999']) {
      const io = privateMountFixture('memfd-fd', false);
      const observed = await observeLinuxColdProcess(
        7,
        {
          ...io,
          link: (file) =>
            file.endsWith('/fd/0')
              ? Promise.resolve('/memfd:fixture\nname (deleted)')
              : namespace === 'shared' && file === '/proc/7/task/7/ns/mnt'
                ? Promise.resolve('mnt:[123]')
                : io.link(file),
          pin: async (file) => ({
            ...(await io.pin(file)),
            ...(file.endsWith('/fd/0') ? { mountId } : {}),
          }),
          text: (file) =>
            file.endsWith('/maps')
              ? Promise.resolve(
                  '1000-2000 rw-s 00000000 00:01 500 /memfd:fixture (deleted)\n',
                )
              : io.text(file),
          identity: (file) =>
            file.includes('/root/memfd:')
              ? Promise.reject(
                  new Error('Kernel shmem has no filesystem projection'),
                )
              : io.identity(file),
        },
        ['/target'],
      );
      expect(observed.linuxPrivateMountUse).toEqual({
        roots: ['/target'],
        affected: false,
      });
    }
  },
);
it.each(['0', '10'])(
  'does not exempt a deleted filesystem file named like memfd (mount=%s)',
  async (mountId) => {
    const io = privateMountFixture('memfd-fd', false);
    const observation = observeLinuxColdProcess(
      7,
      {
        ...io,
        pin: (file) =>
          file.endsWith('/fd/0')
            ? Promise.resolve({ dev: 2049n, ino: 200n, mountId })
            : io.pin(file),
      },
      ['/target'],
    );
    if (mountId === '0')
      await expect(observation).rejects.toMatchObject({
        code: 'inspection-incomplete',
        pid: 7,
      });
    else expect((await observation).linuxPrivateMountUse?.affected).toBe(true);
  },
);
it.each(
  ['shared', 'private'].flatMap((namespace) =>
    ['denied', 'unresolved'].flatMap((reference) =>
      ['00:01', '00:37', '08:02'].map((device) => ({
        namespace,
        reference,
        device,
      })),
    ),
  ),
)(
  'admits disjoint deleted and pathless mappings on $device in a $namespace mount namespace with $reference map_files',
  async ({ namespace, reference, device }) => {
    const io = privateMountFixture('anonymous', false);
    const mappingPins: string[] = [];
    const observed = await observeLinuxColdProcess(
      7,
      {
        ...io,
        link: (file) =>
          namespace === 'shared' && file === '/proc/7/task/7/ns/mnt'
            ? Promise.resolve('mnt:[123]')
            : io.link(file),
        text: (file) =>
          file.endsWith('/maps')
            ? Promise.resolve(
                [
                  '/dev/zero (deleted)',
                  '/memfd:fixture (deleted)',
                  '/SYSV00000000 (deleted)',
                  '/target/removed (deleted)',
                  '[anon_shmem:fixture]',
                  '',
                ]
                  .map(
                    (name, index) =>
                      `${index + 1}000-${index + 2}000 rw-s 00000000 ${device} 200${name ? ` ${name}` : ''}\n`,
                  )
                  .join(''),
              )
            : io.text(file),
        pin: (file) => {
          if (!file.includes('/map_files/')) return io.pin(file);
          mappingPins.push(file);
          if (reference === 'denied')
            return Promise.reject(new Error('map_files denied'));
          return Promise.resolve({
            dev: device === '08:02' ? 2050n : device === '00:37' ? 55n : 1n,
            ino: 200n,
            mountId: '0',
          });
        },
      },
      ['/target'],
    );
    expect(observed.linuxPrivateMountUse).toEqual({
      roots: ['/target'],
      affected: false,
    });
    expect(mappingPins).toEqual([]);
  },
);
it.each(
  ['shared', 'private'].flatMap((namespace) =>
    ['ambiguous-shmem', 'disk-file', 'device-inode'].map((kind) => ({
      namespace,
      kind,
    })),
  ),
)(
  'does not exempt $kind named /dev/zero in a $namespace mount namespace',
  async ({ namespace, kind }) => {
    const io = privateMountFixture('anonymous', false);
    const device =
      kind === 'disk-file' ? '8:2' : kind === 'device-inode' ? '0:6' : '0:1';
    const dev =
      kind === 'disk-file' ? 2050n : kind === 'device-inode' ? 6n : 1n;
    const observation = observeLinuxColdProcess(
      7,
      {
        ...io,
        link: (file) =>
          namespace === 'shared' && file === '/proc/7/task/7/ns/mnt'
            ? Promise.resolve('mnt:[123]')
            : io.link(file),
        entry: async (file) => ({
          ...(await io.entry(file)),
          dev,
        }),
        text: async (file) => {
          if (file.endsWith('/maps'))
            return `1000-2000 rw-s 00000000 ${kind === 'disk-file' ? '08:02' : kind === 'device-inode' ? '00:06' : '00:01'} 500 /dev/zero (deleted)\n`;
          if (file.endsWith('/mountinfo'))
            return (
              (await io.text(file)).replace(
                '1 10 0:1 / /proc',
                '1 10 0:2 / /proc',
              ) +
              `30 10 ${device} / /target rw - ${kind === 'disk-file' ? 'ext4 /dev/sdb1' : 'tmpfs tmpfs'} rw\n`
            );
          return io.text(file);
        },
        pin: (file) =>
          file.includes('/map_files/')
            ? Promise.reject(new Error('map_files denied'))
            : io.pin(file),
      },
      ['/target'],
    );
    await expect(observation).rejects.toMatchObject({
      code: 'inspection-incomplete',
      pid: 7,
      refusals: [expect.objectContaining({ reason: 'map_files denied' })],
    });
  },
);
it('records mixed-UID helpers with a foreign fsuid as named root-principal residuals', async () => {
  const io = privateMountFixture('fd', true);
  const rows = await observeLinuxColdProcesses({
    uid: 1000,
    roots: ['/target'],
    io: {
      ...io,
      text: (file) => {
        if (file === '/proc/7/status')
          return Promise.resolve('Uid:\t1000\t0\t0\t0\n');
        if (file === '/proc/7/stat')
          return Promise.resolve(
            stat(7).replace('name with ) parens', 'fusermount3'),
          );
        return io.text(file);
      },
      link: (file) =>
        file.startsWith('/proc/7/')
          ? Promise.reject(
              Object.assign(new Error('denied'), {
                code: 'EACCES',
                path: file,
              }),
            )
          : io.link(file),
    },
  });
  expect(rows.find((row) => row.pid === 7)).toMatchObject({
    pid: 7,
    scope: 'linux-root-principal',
    comm: 'fusermount3',
    executable: null,
    paths: [],
  });
});
it('keeps user-fsuid helpers in scope despite a foreign effective UID and preserves denied-read diagnostics', async () => {
  const io = privateMountFixture('fd', true);
  await expectLinuxRefusal(
    observeLinuxColdProcesses({
      uid: 1000,
      roots: ['/target'],
      io: {
        ...io,
        text: (file) =>
          file.startsWith('/proc/7/') && file.endsWith('/status')
            ? Promise.resolve('Uid:\t1000\t0\t0\t1000\n')
            : io.text(file),
        link: (file) => {
          if (!file.startsWith('/proc/7/')) return io.link(file);
          const error = Object.assign(new Error(`EPERM: readlink '${file}'`), {
            code: 'EPERM',
            path: file,
          });
          Object.setPrototypeOf(error, null);
          return Promise.reject(error);
        },
      },
    }),
    {
      pid: 7,
      executable: null,
      uids: [1000, 0, 0, 1000],
      reason: "EPERM: readlink '/proc/7/task/7/ns/mnt'",
      executableReadFailure: "EPERM: readlink '/proc/7/exe'",
    },
  );
});
it('keeps the observer descriptor exemption with roots-bound inspection', async () => {
  const io = privateMountFixture('fd', false);
  const rows = await observeLinuxColdProcesses({
    uid: 1000,
    roots: ['/target'],
    io: {
      ...io,
      list: (file) =>
        file === `/proc/${process.pid}/task/${process.pid}/fd`
          ? Promise.reject(
              new Error('Self coordination descriptors are exempt'),
            )
          : io.list(file),
      text: (file) =>
        file === `/proc/${process.pid}/task/${process.pid}/maps`
          ? Promise.reject(new Error('Self mappings are exempt'))
          : io.text(file),
    },
  });
  expect(rows.find((row) => row.pid === process.pid)).toMatchObject({
    scope: 'same-user',
  });
});
it.each([false, true])(
  'inspects a descriptor inherited from a host mount missing in the private namespace (affected=%s)',
  async (affected) => {
    const io = privateMountFixture('fd', false);
    const file = affected ? '/target/gone (deleted)' : '/outside';
    const rows = await observeLinuxColdProcess(
      7,
      {
        ...io,
        text: async (name) => {
          const text = await io.text(name);
          if (name.startsWith('/proc/7/') && name.endsWith('/mountinfo'))
            return text.replace('10 0 ', '110 0 ').replaceAll(' 10 ', ' 110 ');
          return text;
        },
        link: (name) =>
          name.endsWith('/fd/0') ? Promise.resolve(file) : io.link(name),
        pin: (name) =>
          name.endsWith('/fd/0')
            ? Promise.resolve({ dev: 2049n, ino: 500n, mountId: '10' })
            : io.pin(name),
        identity: (name) =>
          name === '/outside'
            ? Promise.resolve({ dev: 2049n, ino: 500n })
            : io.identity(name),
      },
      ['/target'],
    );
    expect(rows.linuxPrivateMountUse).toEqual({ roots: ['/target'], affected });
  },
);
it.each([
  { foreign: 'exited', holderChurn: 'none' },
  { foreign: 'live', holderChurn: 'none' },
  { foreign: 'live', holderChurn: 'status' },
  { foreign: 'live', holderChurn: 'namespace-change' },
  { foreign: 'live', holderChurn: 'namespace-missing' },
])(
  'refuses the live descriptor holder when an inherited foreign proc path races (foreign=$foreign, holder churn=$holderChurn)',
  async ({ foreign, holderChurn }) => {
    const io = privateMountFixture('fd', true);
    const other = process.pid === 999 ? 998 : 999;
    const target = `/proc/${other}/status`;
    let pathReads = 0;
    let statusReadsAfterRace = 0;
    let namespaceReadsAfterRace = 0;
    const gone = (file: string): Error =>
      Object.assign(new Error('foreign proc entry gone'), {
        code: 'ENOENT',
        path: file,
      });
    await expectLinuxRefusal(
      observeLinuxColdProcesses({
        uid: 1000,
        roots: ['/target'],
        io: {
          ...io,
          list: (file) =>
            file === '/proc'
              ? Promise.resolve([
                  String(process.pid),
                  '7',
                  ...(foreign === 'exited' && pathReads ? [] : [String(other)]),
                ])
              : io.list(file),
          text: async (file) => {
            if (
              file === '/proc/7/status' &&
              pathReads &&
              holderChurn === 'status' &&
              ++statusReadsAfterRace > 1
            )
              throw Object.assign(new Error('holder status entry gone'), {
                code: 'ENOENT',
                path: file,
              });
            if (file === target) {
              if (foreign === 'exited' && pathReads) throw gone(file);
              return 'Uid:\t2000\t2000\t2000\t2000\n';
            }
            const text = await io.text(file);
            return file.startsWith('/proc/7/') && file.endsWith('/mountinfo')
              ? text.replace('\n1 10 ', '\n101 10 ')
              : text;
          },
          link: (file) => {
            if (
              file === '/proc/7/task/7/ns/mnt' &&
              pathReads &&
              ++namespaceReadsAfterRace === 1
            ) {
              if (holderChurn === 'namespace-change')
                return Promise.resolve('mnt:[789]');
              if (holderChurn === 'namespace-missing')
                return Promise.reject(gone(file));
            }
            return file === '/proc/7/task/7/fd/0'
              ? Promise.resolve(target)
              : file === '/proc/7/task/7/fd/1'
                ? Promise.resolve('/alias/database')
                : io.link(file);
          },
          pin: (file) =>
            file === '/proc/7/task/7/fd/0'
              ? Promise.resolve({ dev: 1n, ino: 900n, mountId: '1' })
              : file === '/proc/7/task/7/fd/1'
                ? Promise.resolve({ dev: 2049n, ino: 200n, mountId: '20' })
                : io.pin(file),
          identity: (file) => {
            if (file === target) {
              if (++pathReads === 1 || foreign === 'exited')
                return Promise.reject(gone(file));
              return Promise.resolve({ dev: 1n, ino: 900n });
            }
            return file === `/proc/${other}` && foreign === 'exited'
              ? Promise.reject(gone(file))
              : io.identity(file);
          },
        },
      }),
      {
        pid: 7,
        comm: 'name with ) parens',
        executable: '/usr/bin/node',
        reason: 'foreign proc entry gone',
      },
    );
    expect(pathReads).toBe(1);
    if (holderChurn === 'status')
      expect(statusReadsAfterRace).toBeGreaterThan(1);
    if (holderChurn.startsWith('namespace-'))
      expect(namespaceReadsAfterRace).toBe(1);
  },
);
it.each(
  ['process-root', 'thread-root'].flatMap((projection) =>
    ['ENOENT', 'ESRCH'].map((code) => ({ projection, code })),
  ),
)(
  'refuses a missing projected-root path without retrying the live holder ($projection, $code)',
  async ({ projection, code }) => {
    const io = privateMountFixture('fd', false);
    const target = '/proc/999/status';
    const projected =
      projection === 'process-root'
        ? `/proc/7/root${target}`
        : `/proc/7/task/7/root${target}`;
    let reads = 0;
    await expectLinuxRefusal(
      observeLinuxColdProcesses({
        uid: 1000,
        roots: ['/target'],
        io: {
          ...io,
          link: (file) =>
            file === '/proc/7/task/7/fd/0'
              ? Promise.resolve(target)
              : io.link(file),
          pin: (file) =>
            file === '/proc/7/task/7/fd/0'
              ? Promise.resolve({ dev: 1n, ino: 900n, mountId: '1' })
              : io.pin(file),
          identity: (file) => {
            if (file === `/proc/7/task/7/root${target}`) {
              if (++reads === 1)
                return Promise.reject(
                  Object.assign(new Error('projected path gone'), {
                    code,
                    path: projected,
                  }),
                );
              return Promise.resolve({ dev: 1n, ino: 900n });
            }
            return io.identity(file);
          },
        },
      }),
      {
        pid: 7,
        comm: 'name with ) parens',
        reason: 'projected path gone',
      },
    );
    expect(reads).toBe(1);
  },
);
it.each(['live', 'pid-denied', 'stat-malformed', 'task-denied'])(
  'never reclassifies refused evidence after a later PID exit (initial recheck=%s)',
  async (recheck) => {
    const io = privateMountFixture('fd', false);
    let failed = false;
    let exited = false;
    let rechecks = 0;
    const missing = (file: string): Error =>
      Object.assign(new Error('projected evidence missing'), {
        code: 'ENOENT',
        path: file,
      });
    await expectLinuxRefusal(
      observeLinuxColdProcesses({
        uid: 1000,
        roots: ['/target'],
        io: {
          ...io,
          identity: async (file) => {
            if (file === '/proc/7/task/7/root/alias/database' && !failed) {
              failed = true;
              throw missing(file);
            }
            if (file === '/proc/7' && failed) {
              if (exited || ++rechecks > 1) throw missing(file);
              if (recheck === 'pid-denied')
                throw Object.assign(new Error('PID recheck denied'), {
                  code: 'EACCES',
                });
            }
            if (
              failed &&
              file === '/proc/7/task/7' &&
              recheck === 'task-denied'
            )
              throw Object.assign(new Error('Task recheck denied'), {
                code: 'EACCES',
              });
            return io.identity(file);
          },
          link: async (file) => {
            if (failed && file === '/proc/7/task/7/ns/mnt') exited = true;
            return io.link(file);
          },
          text: (file) =>
            failed && file === '/proc/7/stat' && recheck === 'stat-malformed'
              ? Promise.resolve('malformed')
              : io.text(file),
          list: (file) =>
            file === '/proc' && exited
              ? Promise.resolve([String(process.pid)])
              : io.list(file),
        },
      }),
      { pid: 7, reason: 'projected evidence missing' },
    );
    expect(failed).toBe(true);
    expect(exited).toBe(true);
  },
);
it.each(
  ['status', 'stat', 'thread-stat', 'namespace', 'fd', 'map-files'].flatMap(
    (entry) => ['ENOENT', 'ESRCH'].map((code) => ({ entry, code })),
  ),
)(
  'refuses missing $entry evidence while the PID and task remain live ($code)',
  async ({ entry, code }) => {
    const io = privateMountFixture('deleted-maps', false);
    const failedPath =
      entry === 'status' || entry === 'stat'
        ? `/proc/7/${entry}`
        : entry === 'map-files'
          ? '/proc/7/map_files/1000-2000'
          : `/proc/7/task/7/${
              entry === 'thread-stat'
                ? 'stat'
                : entry === 'namespace'
                  ? 'ns/mnt'
                  : 'fd/0'
            }`;
    let failed = false;
    let enumerations = 0;
    const check = (file: string): void => {
      if (file === failedPath && !failed) {
        failed = true;
        throw Object.assign(new Error(`missing ${entry} evidence`), {
          code,
          path: file,
        });
      }
    };
    await expectLinuxRefusal(
      observeLinuxColdProcesses({
        uid: 1000,
        roots: ['/target'],
        io: {
          ...io,
          list: (file) => {
            if (file === '/proc') enumerations++;
            return io.list(file);
          },
          text: async (file) => {
            check(file);
            return io.text(file);
          },
          link: async (file) => {
            check(file);
            return io.link(file);
          },
          pin: async (file) => {
            check(file);
            return io.pin(file);
          },
        },
      }),
      { pid: 7, reason: `missing ${entry} evidence` },
    );
    expect(failed).toBe(true);
    expect(enumerations).toBe(2);
  },
);
it.each([
  'pid-denied',
  'stat-missing',
  'stat-malformed',
  'task-denied',
  'task-esrch',
])(
  'refuses missing evidence when its direct churn recheck is %s',
  async (recheck) => {
    const io = privateMountFixture('fd', false);
    let failed = false;
    let enumerations = 0;
    await expectLinuxRefusal(
      observeLinuxColdProcesses({
        uid: 1000,
        roots: ['/target'],
        io: {
          ...io,
          list: (file) => {
            if (file === '/proc') enumerations++;
            return io.list(file);
          },
          link: async (file) => {
            if (file === '/proc/7/task/7/ns/mnt' && !failed) {
              failed = true;
              throw Object.assign(new Error('missing namespace evidence'), {
                code: 'ENOENT',
                path: file,
              });
            }
            return io.link(file);
          },
          text: async (file) => {
            if (file === '/proc/7/stat' && failed) {
              if (recheck === 'stat-malformed') return 'malformed';
              if (recheck === 'stat-missing')
                throw Object.assign(new Error('stat recheck missing'), {
                  code: 'ENOENT',
                  path: file,
                });
            }
            return io.text(file);
          },
          identity: async (file) => {
            if (
              failed &&
              ((file === '/proc/7' && recheck === 'pid-denied') ||
                (file === '/proc/7/task/7' && recheck.startsWith('task-')))
            )
              throw Object.assign(new Error('recheck denied'), {
                code: recheck === 'task-esrch' ? 'ESRCH' : 'EACCES',
                path: file,
              });
            return io.identity(file);
          },
        },
      }),
      { pid: 7, reason: 'missing namespace evidence' },
    );
    expect(enumerations).toBe(2);
  },
);
it.each(['ENOENT', 'ESRCH'])(
  'retries missing evidence only after directly proving PID replacement (%s)',
  async (code) => {
    const io = privateMountFixture('fd', true);
    let replaced = false;
    const rows = await observeLinuxColdProcesses({
      uid: 1000,
      roots: ['/target'],
      io: {
        ...io,
        text: (file) =>
          file === '/proc/7/stat'
            ? Promise.resolve(stat(7, replaced ? '200' : '100'))
            : io.text(file),
        link: async (file) => {
          if (file === '/proc/7/task/7/ns/mnt' && !replaced) {
            replaced = true;
            throw Object.assign(new Error('instance changed'), {
              code,
              path: file,
            });
          }
          return io.link(file);
        },
      },
    });
    expect(rows.find((row) => row.pid === 7)).toMatchObject({
      scope: 'same-user',
      startIdentity: `linux:v1:7:${boot}:200`,
      linuxPrivateMountUse: { affected: true, roots: ['/target'] },
    });
  },
);
it('preserves a live refusal even when that PID is later proven gone', async () => {
  const io = privateMountFixture('fd', false);
  let failed = false;
  let exited = false;
  let statuses = 0;
  const missing = (file: string): Error =>
    Object.assign(new Error('missing evidence'), {
      code: 'ENOENT',
      path: file,
    });
  await expectLinuxRefusal(
    observeLinuxColdProcesses({
      uid: 1000,
      roots: ['/target'],
      io: {
        ...io,
        list: (file) =>
          file === '/proc' && exited
            ? Promise.resolve([String(process.pid)])
            : io.list(file),
        text: async (file) => {
          if (file === '/proc/7/status' && failed && ++statuses > 1) {
            exited = true;
            throw missing(file);
          }
          return io.text(file);
        },
        link: async (file) => {
          if (file === '/proc/7/task/7/fd/0' && !failed) {
            failed = true;
            throw missing(file);
          }
          return io.link(file);
        },
        identity: async (file) => {
          if (file === '/proc/7' && exited) throw missing(file);
          return io.identity(file);
        },
      },
    }),
    { pid: 7, reason: 'missing evidence' },
  );
  expect(exited).toBe(true);
});
it('records a proven-absent process as exited, not a partial live observation', async () => {
  const io = privateMountFixture('fd', false);
  let enumerations = 0;
  const rows = await observeLinuxColdProcesses({
    uid: 1000,
    roots: ['/target'],
    io: {
      ...io,
      text: (file) =>
        file === '/proc/7/status'
          ? Promise.reject(
              Object.assign(new Error('gone'), { code: 'ENOENT', path: file }),
            )
          : io.text(file),
      identity: (file) =>
        file === '/proc/7'
          ? Promise.reject(
              Object.assign(new Error('gone'), { code: 'ENOENT', path: file }),
            )
          : io.identity(file),
      list: (file) =>
        file === '/proc' && ++enumerations > 1
          ? Promise.resolve([String(process.pid)])
          : io.list(file),
    },
  });
  expect(rows.find((row) => row.pid === 7)).toMatchObject({
    scope: 'exited',
    executable: null,
    paths: [],
  });
});
it.each(['task-gone', 'process-gone', 'task-live'])(
  'rechecks a roots-bound crash helper using direct task lifecycle evidence (%s)',
  async (lifecycle) => {
    const io = privateMountFixture('anonymous', false);
    const helper = 'chrome_crashpad_handler';
    const image = `/archive/app/${helper}`;
    const thread = '/proc/7/task/8';
    let failed = false;
    let listings = 0;
    let enumerations = 0;
    const missing = (file: string): Error =>
      Object.assign(new Error('crash helper directory missing'), {
        code: 'ENOENT',
        path: file,
      });
    const observation = observeLinuxColdProcesses({
      uid: 1000,
      roots: ['/target'],
      io: {
        ...io,
        text: (file) =>
          file === `${thread}/stat` ? Promise.resolve(stat(8)) : io.text(file),
        link: (file) =>
          /^\/proc\/7\/(?:task\/\d+\/)?exe$/.test(file)
            ? Promise.resolve(image)
            : io.link(file),
        identity: async (file) => {
          if (
            failed &&
            ((file === thread && lifecycle === 'task-gone') ||
              (file === '/proc/7' && lifecycle === 'process-gone'))
          )
            throw missing(file);
          return io.identity(file);
        },
        list: async (file) => {
          if (file === '/proc') {
            enumerations++;
            if (failed && lifecycle === 'process-gone')
              return [String(process.pid)];
          }
          if (file === '/proc/7/task')
            return failed && lifecycle === 'task-gone' ? ['7'] : ['7', '8'];
          if (file === `${thread}/root/archive/app` && ++listings === 3) {
            failed = true;
            throw missing(file);
          }
          if (/^\/proc\/7\/task\/\d+\/root\/archive\/app$/.test(file))
            return [helper, 'other-app'];
          return io.list(file);
        },
      },
    });
    if (lifecycle === 'task-live') {
      await expectLinuxRefusal(observation, {
        pid: 7,
        reason: 'crash helper directory missing',
      });
      expect(enumerations).toBe(2);
    } else {
      const row = (await observation).find((candidate) => candidate.pid === 7);
      expect(row).toMatchObject({
        scope: lifecycle === 'process-gone' ? 'exited' : 'same-user',
      });
      if (lifecycle === 'task-gone') {
        expect(row?.linuxExecutableRoot).toBe('/proc/7/task/7/root');
        expect(row?.executableDirectoryEntries).toEqual([helper, 'other-app']);
      }
      expect(enumerations).toBe(lifecycle === 'task-gone' ? 4 : 2);
    }
    expect(failed).toBe(true);
  },
);
it.each([false, true])(
  'fresh whole-user snapshots bound a vanished live thread (persistent=%s)',
  async (persistent) => {
    const io = privateMountFixture('fd', false);
    let reads = 0;
    let vanished = false;
    const observation = observeLinuxColdProcesses({
      uid: 1000,
      roots: ['/target'],
      io: {
        ...io,
        identity: (file) =>
          file === '/proc/7/task/7' && vanished
            ? Promise.reject(
                Object.assign(new Error('task directory gone'), {
                  code: 'ENOENT',
                  path: file,
                }),
              )
            : io.identity(file),
        link: (file) => {
          if (file === '/proc/7/task/7/ns/mnt') {
            vanished = ++reads === 1 || persistent;
            if (vanished)
              return Promise.reject(
                Object.assign(new Error('thread gone'), {
                  code: 'ENOENT',
                  path: file,
                }),
              );
          }
          return io.link(file);
        },
      },
    });
    if (persistent) {
      await expect(observation).rejects.toMatchObject({
        code: 'inspection-incomplete',
        pid: 7,
      });
      expect(reads).toBe(3);
    } else {
      expect(
        (await observation).some(
          (row) => row.pid === 7 && row.scope === 'same-user',
        ),
      ).toBe(true);
      expect(reads).toBeGreaterThan(1);
    }
  },
);
it.each([false, true])(
  'never retries away target-tree mutation mixed with process churn (same PID=%s)',
  async (samePid) => {
    const io = privateMountFixture('fd', false);
    const pid = samePid ? process.pid : 7;
    let namespaceReads = 0;
    let targetReads = 0;
    await expect(
      observeLinuxColdProcesses({
        uid: 1000,
        roots: ['/target'],
        io: {
          ...io,
          link: (file) => {
            if (
              file === `/proc/${pid}/task/${pid}/ns/mnt` &&
              ++namespaceReads === 1
            )
              return Promise.reject(
                Object.assign(new Error('thread gone'), {
                  code: 'ENOENT',
                  path: file,
                }),
              );
            return io.link(file);
          },
          identity: (file) =>
            file === `/proc/${pid}/task/${pid}` && namespaceReads > 0
              ? Promise.reject(
                  Object.assign(new Error('task directory gone'), {
                    code: 'ENOENT',
                    path: file,
                  }),
                )
              : io.identity(file),
          entry: async (file) => {
            const entry = await io.entry(file);
            return file === '/target/database' && ++targetReads === 2
              ? { ...entry, ctimeNs: 1n }
              : entry;
          },
        },
      }),
    ).rejects.toThrow('Linux target changed');
    expect(targetReads).toBe(2);
    expect(namespaceReads).toBe(1);
  },
);
it('fresh snapshots inspect a reused PID instead of dropping its affected replacement', async () => {
  const io = privateMountFixture('fd', true);
  let reads = 0;
  const rows = await observeLinuxColdProcesses({
    uid: 1000,
    roots: ['/target'],
    io: {
      ...io,
      text: (file) =>
        file === '/proc/7/stat'
          ? Promise.resolve(stat(7, ++reads === 1 ? '100' : '200'))
          : io.text(file),
    },
  });
  expect(rows.find((row) => row.pid === 7)).toMatchObject({
    scope: 'same-user',
    startIdentity: `linux:v1:7:${boot}:200`,
    linuxPrivateMountUse: { affected: true, roots: ['/target'] },
  });
});
it.each([
  'permission',
  'missing-fd',
  'fd-identity-race',
  'pinned-path-identity',
  'namespace-race',
  'root-identity-race',
  'mount-race',
  'maps-race',
  'tree-race',
  'tree-unreadable',
  'tree-list-race',
  'user-namespace',
  'pid-namespace',
  'path-identity',
])(
  'refuses private mount %s with process or census attribution (fixture only)',
  async (failure) => {
    const io = privateMountFixture('fd', false);
    let reads = 0;
    const altered: LinuxColdIO = {
      ...io,
      text: async (file) => {
        if (
          (failure === 'mount-race' && file === '/proc/7/task/7/mountinfo') ||
          (failure === 'maps-race' && file === '/proc/7/task/7/maps')
        ) {
          const value = await io.text(file);
          return ++reads > 1 ? `${value}\n` : value;
        }
        return io.text(file);
      },
      pin: async (file) => {
        if (failure === 'permission' && file.endsWith('/fd/0'))
          throw Object.assign(new Error('denied'), {
            code: 'EACCES',
            path: file,
          });
        const identity = await io.pin(file);
        if (failure === 'pinned-path-identity' && file.endsWith('/fd/0'))
          return { ...identity, ino: 999n };
        if (
          failure === 'fd-identity-race' &&
          file.endsWith('/fd/0') &&
          ++reads > 1
        )
          return { ...identity, ino: 999n };
        return identity;
      },
      identity: async (file) => {
        if (failure === 'permission' && file.endsWith('/fd/0'))
          throw Object.assign(new Error('denied'), {
            code: 'EACCES',
            path: file,
          });
        if (
          failure === 'path-identity' &&
          file.endsWith('/root/alias/database')
        )
          return { dev: 2049n, ino: 1234n };
        if (
          failure === 'root-identity-race' &&
          file === '/proc/7/task/7/root' &&
          ++reads > 1
        )
          return { dev: 2049n, ino: 999n };
        return io.identity(file);
      },
      entry: async (file) => {
        if (failure === 'tree-unreadable' && file === '/target/database')
          throw new Error('Target metadata unreadable');
        const entry = await io.entry(file);
        return failure === 'tree-race' &&
          file === '/target/database' &&
          ++reads > 1
          ? { ...entry, ino: 999n }
          : entry;
      },
      list: async (file) =>
        failure === 'tree-list-race' && file === '/target' && ++reads > 1
          ? []
          : io.list(file),
      link: async (file) => {
        if (failure === 'missing-fd' && file.endsWith('/fd/0'))
          throw Object.assign(new Error('closed'), {
            code: 'ENOENT',
            path: file,
          });
        if (
          failure === 'namespace-race' &&
          file === '/proc/7/task/7/ns/mnt' &&
          ++reads > 1
        )
          return 'mnt:[789]';
        if (
          (failure === 'user-namespace' &&
            file.endsWith('/ns/user') &&
            !file.startsWith('/proc/self/')) ||
          (failure === 'pid-namespace' &&
            file.endsWith('/ns/pid') &&
            !file.startsWith('/proc/self/'))
        )
          return 'namespace:[other]';
        return io.link(file);
      },
    };
    await expect(
      observeLinuxColdProcess(7, altered, ['/target']),
    ).rejects.toMatchObject({
      code: 'inspection-incomplete',
      pid: failure.startsWith('tree-') ? null : 7,
      ...(failure.startsWith('tree-') ? { comm: null } : {}),
    });
  },
);
it('censuses nested descendants rather than comparing only root inodes', async () => {
  const io = privateMountFixture('identity-only', true);
  const observed = await observeLinuxColdProcess(
    7,
    {
      ...io,
      list: async (file) =>
        file === '/target'
          ? ['nested']
          : file === '/target/nested'
            ? ['database']
            : io.list(file),
      entry: async (file) => ({
        ...(await io.entry(file)),
        mode: file.endsWith('/database') ? 0o100600n : 0o040700n,
        ino:
          file === '/target' ? 100n : file === '/target/nested' ? 101n : 200n,
      }),
    },
    ['/target'],
  );
  expect(observed.linuxPrivateMountUse?.affected).toBe(true);
});
it.each(['empty', 'absent', 'appeared', 'ancestor-race'])(
  'private mount census handles %s roots without inventing membership',
  async (scenario) => {
    const io = privateMountFixture('fd', false);
    let roots = 0,
      parents = 0;
    const root = '/parent/target';
    const altered: LinuxColdIO = {
      ...io,
      list: async (file) => (file === root ? [] : io.list(file)),
      entry: async (file) => {
        if (
          file === root &&
          scenario !== 'empty' &&
          (++roots === 1 || scenario !== 'appeared')
        )
          throw Object.assign(new Error('missing target'), { code: 'ENOENT' });
        return {
          ...(await io.entry('/target')),
          ctimeNs:
            file === '/parent' && scenario === 'ancestor-race' && ++parents > 1
              ? 1n
              : 0n,
        };
      },
    };
    const observation = observeLinuxColdProcess(7, altered, [root]);
    if (scenario === 'appeared' || scenario === 'ancestor-race')
      await expect(observation).rejects.toMatchObject({
        code: 'inspection-incomplete',
        pid: null,
        comm: null,
      });
    else
      await expect(observation).resolves.toMatchObject({
        linuxPrivateMountUse: { roots: [root], affected: false },
      });
  },
);
it.each(['detached-fd', 'denied-map', 'changed-mount-id'])(
  'refuses %s instead of guessing deleted or detached mount membership',
  async (failure) => {
    const io = privateMountFixture(
      failure === 'denied-map' ? 'deleted-maps' : 'deleted',
      false,
    );
    let pins = 0;
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...io,
          pin: async (file) => {
            if (file.includes('/map_files/'))
              throw Object.assign(new Error('map_files denied'), {
                code: 'EPERM',
                path: file,
              });
            const pinned = await io.pin(file);
            return file.endsWith('/fd/0') &&
              (failure === 'detached-fd' || ++pins > 1)
              ? { ...pinned, mountId: '999' }
              : pinned;
          },
        },
        ['/target'],
      ),
    ).rejects.toMatchObject({ code: 'inspection-incomplete', pid: 7 });
  },
);

it('binds private mount receipts to the exact roots and supports a complete whole-host snapshot (fixture only)', async () => {
  const io = privateMountFixture('fd', false);
  const rows = await observeLinuxColdProcesses({
    io,
    uid: 1000,
    roots: ['/target'],
  });
  expect(rows.find((row) => row.pid === 7)?.linuxPrivateMountUse).toEqual({
    roots: ['/target'],
    affected: false,
  });
  expect(rows.find((row) => row.pid === process.pid)?.scope).toBe('same-user');
});

it.each([false, true])(
  'inspects the stock snapd-desktop-integration private mount layout (affected=%s, fixture only)',
  async (affected) => {
    const io = privateMountFixture('anonymous', false);
    const image =
      '/snap/snapd-desktop-integration/315/usr/bin/snapd-desktop-integration';
    const descriptorPath = affected
      ? '/var/lib/snapd/hostfs/target/database'
      : '/tmp/session';
    const descriptorIdentity = affected
      ? { dev: 2049n, ino: 200n, mountId: '33' }
      : { dev: 42n, ino: 502n, mountId: '32' };
    // Ubuntu snap layout: squashfs image, private tmpfs, hostfs bind and nsfs handle.
    const mounts =
      (await io.text('/proc/self/mountinfo')) +
      '31 10 7:9 / /snap/snapd-desktop-integration/315 ro - squashfs /dev/loop9 ro\n' +
      '32 10 0:42 / /tmp rw - tmpfs tmpfs rw\n' +
      '33 10 8:1 / /var/lib/snapd/hostfs rw - ext4 /dev/sda1 rw\n' +
      '2296 10 0:5 mnt:[4026532783] /run/snapd/ns/snapd-desktop-integration.mnt rw - nsfs nsfs rw\n';
    const snap: LinuxColdIO = {
      ...io,
      text: async (file) => {
        if (file.startsWith('/proc/7/')) {
          if (file.endsWith('/stat'))
            return stat(7).replace('name with ) parens', 'user-session-he');
          if (file.endsWith('/mountinfo')) return mounts;
          if (file.endsWith('/maps'))
            return `1000-2000 r-xp 00000000 07:09 501 ${image}\n2000-3000 rw-p 00000000 00:00 0 [anon: [v8] heap]\n`;
        }
        return io.text(file);
      },
      link: async (file) => {
        if (file === '/proc/7/task/7/exe' || file === '/proc/7/exe')
          return image;
        if (file === '/proc/7/task/7/fd/0') return descriptorPath;
        if (file === '/proc/7/task/7/fd/1') return 'mnt:[4026532783]';
        return io.link(file);
      },
      pin: async (file) => {
        if (file === '/proc/7/task/7/exe')
          return { dev: 1801n, ino: 501n, mountId: '31' };
        if (file === '/proc/7/task/7/fd/0') return descriptorIdentity;
        return io.pin(file);
      },
      identity: async (file) => {
        if (
          file === '/proc/7/task/7/exe' ||
          file === `/proc/7/task/7/root${image}`
        )
          return { dev: 1801n, ino: 501n };
        if (
          file === '/proc/7/task/7/fd/0' ||
          file === `/proc/7/task/7/root${descriptorPath}`
        )
          return descriptorIdentity;
        if (file === image || file === descriptorPath)
          throw new Error(
            'Private snap paths must resolve through the process root',
          );
        return io.identity(file);
      },
    };
    const rows = await observeLinuxColdProcesses({
      io: snap,
      uid: 1000,
      roots: ['/target'],
    });
    expect(rows.find((row) => row.pid === 7)).toMatchObject({
      comm: 'user-session-he',
      executable: image,
      linuxExecutableRoot: '/proc/7/task/7/root',
      linuxPrivateMountUse: { roots: ['/target'], affected },
    });
  },
);

if (process.platform === 'linux' || process.platform === 'win32') {
  const observe =
    process.platform === 'win32'
      ? (pid: number): Promise<NativeColdProcess> =>
          observeWindowsColdProcess(helper, pid)
      : observeLinuxColdProcess;
  it('executes native image, cwd, open-file and exited-process observations against a real child', async () => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), 'cold-native-')),
    );
    const file = join(
      directory,
      process.platform === 'win32'
        ? 'open file with spaces (deleted)'
        : 'open file with spaces',
    );
    let child: ChildProcess | undefined;
    try {
      await writeFile(file, 'opaque fixture');
      child = spawn(
        process.execPath,
        [
          '-e',
          `require('fs').openSync(${JSON.stringify(file)},'r');process.send('ready');process.on('message',()=>process.exit(0))`,
        ],
        { cwd: directory, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
      );
      await once(child, 'message', { signal: AbortSignal.timeout(5000) });
      const pid = child.pid;
      if (!pid) throw new Error('No child PID');
      async function diagnosedObserve(): Promise<NativeColdProcess> {
        try {
          return await observe(pid ?? 0);
        } catch (original) {
          if (process.platform !== 'win32') throw original;
          try {
            const raw = await promisify(execFile)(
              helper,
              ['--cold-process', String(pid)],
              {
                env: {},
                windowsHide: true,
                timeout: 35_000,
                maxBuffer: 64 << 20,
              },
            );
            throw new Error(
              `Adapter refused but diagnostic run succeeded: ${raw.stdout.slice(-200)}, stderr=${raw.stderr}`,
            );
          } catch (diagnostic) {
            if (diagnostic instanceof Error && 'stderr' in diagnostic)
              throw new Error(
                `Native helper failure: ${String(diagnostic.stderr)}`,
              );
            throw diagnostic;
          }
        }
      }
      const first = await diagnosedObserve();
      const second = await diagnosedObserve();
      expect(first.startIdentity).toBe(second.startIdentity);
      expect(first.executable?.toLowerCase()).toBe(
        (await realpath(process.execPath)).toLowerCase(),
      );
      const normal = (value: string): string =>
        value
          .replace(/^\\\\\?\\/, '')
          .replace(/[\\/]+$/, '')
          .toLowerCase();
      expect(first.paths.map(normal)).toEqual(
        expect.arrayContaining([normal(directory), normal(file)]),
      );
      const closed = once(child, 'close');
      child.send('exit');
      await closed;
      child = undefined;
      await expect(observe(pid)).rejects.toThrow();
    } finally {
      if (child) {
        const closed = once(child, 'close');
        child.kill();
        await closed;
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
  it('native inaccessible inspection refuses', async () => {
    if (process.platform === 'linux' && process.getuid?.() === 0)
      throw new Error('Qualify with a non-root user');
    await expect(
      observe(process.platform === 'win32' ? 4 : 1),
    ).rejects.toThrow();
  });
}
if (process.platform === 'linux') {
  it('a real non-dumpable same-user ssh-agent is not exempted as a service manager', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cold-agent-'));
    const child = spawn(
      '/usr/bin/ssh-agent',
      ['-D', '-a', join(directory, 'agent.sock')],
      {
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    try {
      await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
      if (!child.pid) throw new Error('No ssh-agent fixture PID');
      await expect(observeLinuxColdProcess(child.pid)).rejects.toMatchObject({
        name: 'LinuxColdInspectionError',
        code: 'inspection-incomplete',
        pid: child.pid,
        comm: 'ssh-agent',
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill();
        await closed;
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);
}
if (process.platform === 'win32') {
  it('observes an x86 WOW64 child cwd through its 32-bit PEB', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cold-wow64-'));
    const cmd = join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'SysWOW64',
      'cmd.exe',
    );
    const child = spawn(cmd, ['/d', '/q', '/k', 'echo cold-ready'], {
      cwd: directory,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    try {
      await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
      if (!child.pid) throw new Error('No WOW64 child PID');
      const { stdout, stderr } = await promisify(execFile)(
        helper,
        ['--cold-process', String(child.pid)],
        { env: {}, windowsHide: true, timeout: 35_000, maxBuffer: 64 << 20 },
      );
      expect(stderr).toBe('');
      const observed = parseWindowsColdObservation(stdout)[0];
      const normal = (file: string): string =>
        file
          .replace(/^\\\\\?\\/, '')
          .replace(/[\\/]+$/, '')
          .toLowerCase();
      expect(normal(observed?.executable ?? '')).toBe(normal(cmd));
      expect(observed?.paths.map(normal)).toContain(
        normal(await realpath(directory)),
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill();
        await closed;
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 40_000);
  if (process.arch === 'arm64') {
    const inspectPe = async (
      binary: string,
    ): Promise<{ machine: number; chpePointer: bigint }> => {
      const chpeRequiredSize = 0xc8 + 8;
      const minOptionalHeaderSize = 112 + 11 * 8;
      const bytes = await readFile(binary);
      if (bytes.length < 64) {
        throw new Error(`Truncated DOS header in PE fixture ${binary}`);
      }
      const peOffset = bytes.readUInt32LE(60);
      const optOffset = peOffset + 24;
      if (optOffset > bytes.length) {
        throw new Error(`Truncated PE/COFF header in ${binary}`);
      }
      const peSignature = bytes.readUInt32LE(peOffset);
      if (peSignature !== 0x00004550) {
        throw new Error(
          `Expected PE signature 0x00004550 in ${binary}, got 0x${peSignature.toString(16)}`,
        );
      }
      const machine = bytes.readUInt16LE(peOffset + 4);
      const numSections = bytes.readUInt16LE(peOffset + 6);
      const optSize = bytes.readUInt16LE(peOffset + 20);
      if (
        optSize < minOptionalHeaderSize ||
        optOffset + optSize > bytes.length
      ) {
        throw new Error(
          `PE optional header in ${binary} is too small or truncated (SizeOfOptionalHeader=${optSize}, required>=${minOptionalHeaderSize})`,
        );
      }
      const optMagic = bytes.readUInt16LE(optOffset);
      if (optMagic !== 0x20b) {
        throw new Error(
          `Expected PE32+ optional header magic 0x20b in ${binary}, got 0x${optMagic.toString(16)}`,
        );
      }
      const numRvaAndSizes = bytes.readUInt32LE(optOffset + 108);
      if (numRvaAndSizes <= 10) {
        throw new Error(
          `PE fixture ${binary} has no load-config data directory (NumberOfRvaAndSizes=${numRvaAndSizes})`,
        );
      }
      const lcRva = bytes.readUInt32LE(optOffset + 112 + 10 * 8);
      const lcDirSize = bytes.readUInt32LE(optOffset + 112 + 10 * 8 + 4);
      if (lcRva === 0 || lcDirSize < chpeRequiredSize) {
        throw new Error(
          `PE fixture ${binary} load-config directory is missing or too small for CHPEMetadataPointer (rva=0x${lcRva.toString(16)}, size=${lcDirSize}, required>=${chpeRequiredSize})`,
        );
      }
      const secOffset = optOffset + optSize;
      if (secOffset + numSections * 40 > bytes.length) {
        throw new Error(`Truncated PE section table in ${binary}`);
      }
      let lcFileOffset = -1;
      for (let i = 0; i < numSections; i += 1) {
        const section = secOffset + i * 40;
        const va = bytes.readUInt32LE(section + 12);
        const rawSize = bytes.readUInt32LE(section + 16);
        const rawPtr = bytes.readUInt32LE(section + 20);
        if (lcRva >= va && lcRva + chpeRequiredSize <= va + rawSize) {
          lcFileOffset = rawPtr + (lcRva - va);
          break;
        }
      }
      if (lcFileOffset < 0 || lcFileOffset + chpeRequiredSize > bytes.length) {
        throw new Error(
          `PE load-config directory in ${binary} does not fit within section/file bounds`,
        );
      }
      const lcStructSize = bytes.readUInt32LE(lcFileOffset);
      if (lcStructSize < chpeRequiredSize) {
        throw new Error(
          `PE fixture ${binary} IMAGE_LOAD_CONFIG_DIRECTORY64.Size=${lcStructSize} is smaller than required ${chpeRequiredSize} for CHPEMetadataPointer`,
        );
      }
      return {
        machine,
        chpePointer: bytes.readBigUInt64LE(lcFileOffset + 0xc8),
      };
    };

    const waitForFixtureReady = (
      child: ChildProcess,
      targetName: string,
      timeoutMs: number,
    ): Promise<void> =>
      new Promise((resolveReady, rejectReady) => {
        const stdout = child.stdout;
        let timer: NodeJS.Timeout | null = null;
        const cleanup = (): void => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          child.off('error', onError);
          child.off('exit', onExit);
          stdout?.off('data', onData);
        };
        const onError = (error: Error): void => {
          cleanup();
          rejectReady(
            new Error(
              `Failed to spawn real ${targetName} child: ${error.message}`,
            ),
          );
        };
        const onExit = (
          code: number | null,
          signal: NodeJS.Signals | null,
        ): void => {
          cleanup();
          rejectReady(
            new Error(
              `Real ${targetName} child exited before readiness (code=${String(code)}, signal=${String(signal)})`,
            ),
          );
        };
        const onData = (): void => {
          cleanup();
          resolveReady();
        };
        child.once('error', onError);
        child.once('exit', onExit);
        if (!stdout) {
          cleanup();
          rejectReady(new Error(`Real ${targetName} child has no stdout pipe`));
          return;
        }
        timer = setTimeout(() => {
          cleanup();
          rejectReady(
            new Error(
              `Timed out after ${timeoutMs} ms waiting for real ${targetName} child readiness`,
            ),
          );
        }, timeoutMs);
        stdout.once('data', onData);
      });

    const verifyRealArm64TargetRefusal = async (target: {
      name: string;
      fileTag: string;
      component: string;
      vsArch: 'x64' | 'arm64';
      clFlags: string[];
      linkFlags: string[];
      expectChpe: boolean;
    }): Promise<void> => {
      const programFiles = process.env['ProgramFiles(x86)'];
      const systemRoot = process.env.SystemRoot;
      if (!programFiles || !systemRoot) {
        throw new Error(
          `Windows C++ build tools environment is required to build real ${target.name} cold-refusal fixture`,
        );
      }
      const vswhere = join(
        programFiles,
        'Microsoft Visual Studio/Installer/vswhere.exe',
      );
      const directory = await mkdtemp(
        join(tmpdir(), `cold-arm64-refuse-${target.fileTag}-`),
      );
      try {
        const source = join(directory, 'hold.c');
        await writeFile(
          source,
          [
            '#include <windows.h>',
            '#include <stdio.h>',
            'int main(void) {',
            '  char b = 0;',
            '  DWORD n = 0;',
            '  puts("ready");',
            '  fflush(stdout);',
            '  ReadFile(GetStdHandle(STD_INPUT_HANDLE), &b, 1, &n, NULL);',
            '  return 0;',
            '}',
            '',
          ].join('\n'),
        );
        const { stdout: installationOut } = await promisify(execFile)(
          vswhere,
          [
            '-latest',
            '-products',
            '*',
            '-requires',
            target.component,
            '-property',
            'installationPath',
          ],
          { windowsHide: true, timeout: 15_000 },
        );
        const installation = installationOut.trim();
        if (
          !/^[A-Za-z]:\\/.test(installation) ||
          /["%\r\n&|<>^!]/.test(installation)
        ) {
          throw new Error(
            `Visual Studio component ${target.component} is required to verify real ${target.name} refusal on ARM64`,
          );
        }
        const { stdout: envOut } = await promisify(execFile)(
          join(systemRoot, 'System32/cmd.exe'),
          [
            '/d',
            '/s',
            '/c',
            `"call "${join(installation, 'Common7/Tools/VsDevCmd.bat')}" -no_logo -arch=${target.vsArch} >nul && set"`,
          ],
          {
            windowsVerbatimArguments: true,
            windowsHide: true,
            timeout: 30_000,
            maxBuffer: 2 << 20,
          },
        );
        const env = Object.fromEntries(
          envOut.split(/\r?\n/).flatMap((line) => {
            const at = line.indexOf('=');
            return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [];
          }),
        );
        const binary = join(directory, `hold-${target.fileTag}.exe`);
        await promisify(execFile)(
          'cl.exe',
          [
            '/nologo',
            '/O2',
            '/MT',
            ...target.clFlags,
            source,
            `/Fe:${binary}`,
            `/Fo:${binary}.obj`,
            '/link',
            ...target.linkFlags,
          ],
          {
            cwd: directory,
            env,
            windowsHide: true,
            timeout: 60_000,
            maxBuffer: 1 << 20,
          },
        );
        const pe = await inspectPe(binary);
        expect(pe.machine).toBe(0x8664);
        if (target.expectChpe) {
          expect(pe.chpePointer).not.toBe(0n);
        } else {
          expect(pe.chpePointer).toBe(0n);
        }
        const child = spawn(binary, [], {
          cwd: directory,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        try {
          await waitForFixtureReady(child, target.name, 5000);
          if (!child.pid) throw new Error(`No ${target.name} child PID`);
          let helperError:
            | (Error & {
                code?: number | string | null;
                stdout?: string;
                stderr?: string;
              })
            | undefined;
          try {
            await promisify(execFile)(
              helper,
              ['--cold-process', String(child.pid)],
              {
                env: {},
                windowsHide: true,
                timeout: 35_000,
                maxBuffer: 64 << 20,
              },
            );
          } catch (caught) {
            helperError = caught as typeof helperError;
          }
          expect(helperError).toBeDefined();
          expect(helperError?.code).toBe(1);
          expect(helperError?.stdout ?? '').not.toMatch(/^(?:p |complete )/m);
          expect(helperError?.stderr ?? '').toMatch(
            new RegExp(
              `refused pid=${child.pid} stage=ProcessMachineTypeInfo access=0x[0-9a-f]+ win32=50 ntstatus=0x00000000`,
            ),
          );
          await expect(
            observeWindowsColdProcess(helper, child.pid),
          ).rejects.toThrow(/ProcessMachineTypeInfo/);
        } finally {
          child.stdin?.end();
          if (child.exitCode === null && child.signalCode === null) {
            await new Promise<void>((resolveClose) => {
              const finish = (): void => {
                clearTimeout(closeTimer);
                child.off('close', finish);
                child.off('error', finish);
                resolveClose();
              };
              const closeTimer = setTimeout(() => {
                child.stdin?.destroy();
                child.stdout?.destroy();
                child.stderr?.destroy();
                child.kill();
                finish();
              }, 5_000);
              child.once('close', finish);
              child.once('error', finish);
              child.kill();
            });
          }
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      } finally {
        await rm(directory, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      }
    };

    it(
      'refuses a real emulated x64 child at ProcessMachineTypeInfo on ARM64',
      () =>
        verifyRealArm64TargetRefusal({
          name: 'x64',
          fileTag: 'x64',
          component: 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
          vsArch: 'x64',
          clFlags: [],
          linkFlags: ['/MACHINE:X64'],
          expectChpe: false,
        }),
      200_000,
    );

    it(
      'refuses a real ARM64EC child at ProcessMachineTypeInfo on ARM64',
      () =>
        verifyRealArm64TargetRefusal({
          name: 'ARM64EC',
          fileTag: 'arm64ec',
          component: 'Microsoft.VisualStudio.Component.VC.Tools.ARM64EC',
          vsArch: 'arm64',
          clFlags: ['/arm64EC'],
          linkFlags: ['/MACHINE:ARM64EC'],
          expectChpe: true,
        }),
      200_000,
    );
  }
  it('does not replace a missing native helper', async () => {
    await expect(
      observeWindowsColdProcesses(
        join('C:\\missing', 'canopy-process-identity.exe'),
      ),
    ).rejects.toThrow();
  });
}

it('observes and rechecks more than 100,000 target entries without excluding node_modules', async () => {
  const base = privateMountFixture('fd', false);
  const count = 60_000;
  let censused = 0,
    rechecked = 0;
  const names = Array.from({ length: count }, (_, index) => String(index));
  const io: LinuxColdIO = {
    ...base,
    list: async (file) =>
      file === '/target'
        ? ['node_modules', 'other']
        : file === '/target/node_modules' || file === '/target/other'
          ? names
          : base.list(file),
    entry: async (file) => {
      if (!file.startsWith('/target/')) return base.entry(file);
      const leaf = file.split('/')[3];
      const directory = file.startsWith('/target/other') ? 2 : 1;
      return {
        dev: 2049n,
        ino:
          leaf === undefined
            ? BigInt(100 + directory)
            : BigInt(1000 + directory * count + Number(leaf)),
        mode: leaf === undefined ? 0o040700n : 0o100600n,
        ctimeNs: 0n,
        mtimeNs: 0n,
      };
    },
  };
  const rows = await observeLinuxColdProcesses({
    uid: 1000,
    roots: ['/target', '/target/node_modules'],
    io,
    census: {
      predictApplyPeak: true,
      onProgress: (phase, completed) => {
        if (phase === 'census') censused = completed;
        else rechecked = completed;
      },
    },
  });
  expect(
    rows.find((row) => row.pid === 7)?.linuxPrivateMountUse?.affected,
  ).toBe(false);
  expect(censused).toBe(120_003);
  expect(rechecked).toBe(censused);
});

it.each(['single', 'snapshot'] as const)(
  'excludes slow census and recheck from the %s proc deadline',
  async (mode) => {
    const base = privateMountFixture('fd', false);
    let clock = 0;
    const now = jest.spyOn(performance, 'now').mockImplementation(() => clock);
    let completed = 0;
    const io: LinuxColdIO = {
      ...base,
      entry: async (file) => {
        const entry = await base.entry(file);
        if (file === '/target/database') clock += 31_000;
        return entry;
      },
    };
    try {
      const census = {
        onProgress: (_phase: 'census' | 'recheck', count: number): void => {
          completed = count;
        },
      };
      if (mode === 'single')
        await observeLinuxColdProcess(7, io, ['/target'], census);
      else
        await observeLinuxColdProcesses({
          io,
          uid: 1000,
          roots: ['/target'],
          census,
        });
      expect(completed).toBe(2);
      expect(clock).toBe(62_000);
    } finally {
      now.mockRestore();
    }
  },
);

it.each(['single', 'snapshot'] as const)(
  'attributes the %s census memory guard to the root, not an operator PID',
  async (mode) => {
    const base = privateMountFixture('fd', false);
    const census = { predictApplyPeak: true, entryCap: 4098 };
    const observation =
      mode === 'single'
        ? observeLinuxColdProcess(7, base, ['/target'], census)
        : observeLinuxColdProcesses({
            io: base,
            uid: 1000,
            roots: ['/target'],
            census,
          });
    const reason: unknown = expect.stringContaining(
      'root="/target" completed=1 reached=2 applyPeak=4100 cap=4098',
    );
    await expect(observation).rejects.toMatchObject({
      code: 'inspection-incomplete',
      pid: null,
      comm: null,
      refusals: [expect.objectContaining({ reason })],
    });
  },
);

it('retains the four-second bound on a proc read', async () => {
  jest.useFakeTimers();
  const base = privateMountFixture('fd', false);
  const observation = observeLinuxColdProcess(7, {
    ...base,
    text: (file) =>
      file === '/proc/self/mountinfo'
        ? new Promise<string>(() => {})
        : base.text(file),
  });
  const refused = expect(observation).rejects.toThrow(
    'Proc observation deadline exceeded',
  );
  try {
    await jest.advanceTimersByTimeAsync(4001);
    await refused;
  } finally {
    jest.useRealTimers();
  }
});

it('retains the total proc budget after census work is excluded', async () => {
  const base = privateMountFixture('fd', false);
  let clock = 0;
  const now = jest.spyOn(performance, 'now').mockImplementation(() => clock);
  try {
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...base,
          text: async (file) => {
            const value = await base.text(file);
            if (file === '/proc/7/stat') clock += 30_001;
            return value;
          },
        },
        ['/target'],
      ),
    ).rejects.toThrow('Proc observation deadline exceeded');
  } finally {
    now.mockRestore();
  }
});

it.each(['single', 'snapshot'] as const)(
  'counts existing replicas against the %s apply-peak reservation instead of doubling them again',
  async (mode) => {
    const base = privateMountFixture('fd', false);
    const io: LinuxColdIO = {
      ...base,
      entry: async (file) => {
        const entry = await base.entry(file.replace('/replica', '/target'));
        return file.startsWith('/replica')
          ? { ...entry, ino: entry.ino + 1000n }
          : entry;
      },
      list: (file) => base.list(file.replace('/replica', '/target')),
    };
    const census = {
      predictApplyPeak: true,
      entryCap: 4100,
      sourceRoot: '/target',
      replicaRoots: ['/replica'],
    };
    if (mode === 'single')
      await expect(
        observeLinuxColdProcess(7, io, ['/target', '/replica'], census),
      ).resolves.toMatchObject({ pid: 7 });
    else
      await expect(
        observeLinuxColdProcesses({
          io,
          uid: 1000,
          roots: ['/target', '/replica'],
          census,
        }),
      ).resolves.toHaveLength(2);
  },
);

it.each(['cycle', 'duplicate-names'] as const)(
  'keeps %s a census refusal without process attribution',
  async (failure) => {
    const base = privateMountFixture('fd', false);
    const reason: unknown = expect.stringContaining(
      failure === 'cycle'
        ? 'Cyclic Linux target directory'
        : 'Incomplete Linux target directory',
    );
    await expect(
      observeLinuxColdProcess(
        7,
        {
          ...base,
          entry: async (file) =>
            file === '/target/cycle' ? base.entry('/target') : base.entry(file),
          list: async (file) =>
            file === '/target'
              ? failure === 'cycle'
                ? ['cycle']
                : ['database', 'database']
              : base.list(file),
        },
        ['/target'],
      ),
    ).rejects.toMatchObject({
      code: 'inspection-incomplete',
      pid: null,
      comm: null,
      refusals: [expect.objectContaining({ reason })],
    });
  },
);

it('retains an actual census memory guard after apply-peak admission', async () => {
  const base = privateMountFixture('fd', false);
  const reason: unknown = expect.stringContaining(
    'completed=2 reached=3 applyPeak=3 cap=2',
  );
  await expect(
    observeLinuxColdProcess(
      7,
      {
        ...base,
        list: async (file) =>
          file === '/target' ? ['database', 'second'] : base.list(file),
      },
      ['/target'],
      { entryCap: 2 },
    ),
  ).rejects.toMatchObject({
    pid: null,
    comm: null,
    refusals: [expect.objectContaining({ reason })],
  });
});

it.each(['single', 'snapshot'] as const)(
  'bounds hung census and recheck metadata calls for %s observation',
  async (mode) => {
    for (const operation of ['entry', 'list'] as const) {
      for (const phase of ['census', 'recheck'] as const) {
        jest.useFakeTimers();
        const base = privateMountFixture('fd', false);
        let calls = 0;
        const hangs = (file: string): boolean =>
          file === '/target' &&
          ++calls === (phase === 'census' ? 1 : operation === 'entry' ? 4 : 2);
        const io: LinuxColdIO = {
          ...base,
          entry: (file) =>
            operation === 'entry' && hangs(file)
              ? new Promise<never>(() => {})
              : base.entry(file),
          list: (file) =>
            operation === 'list' && hangs(file)
              ? new Promise<never>(() => {})
              : base.list(file),
        };
        const census = {};
        const observation =
          mode === 'single'
            ? observeLinuxColdProcess(7, io, ['/target'], census)
            : observeLinuxColdProcesses({
                io,
                uid: 1000,
                roots: ['/target'],
                census,
              });
        const reason: unknown = expect.stringContaining(
          'metadata read deadline exceeded',
        );
        const refused = expect(observation).rejects.toMatchObject({
          pid: null,
          comm: null,
          refusals: [expect.objectContaining({ reason })],
        });
        try {
          await jest.advanceTimersByTimeAsync(4001);
          await refused;
        } finally {
          jest.useRealTimers();
        }
      }
    }
  },
);

it('lowers the installed census guard for a small V8 heap before allocating a large tree', async () => {
  const heap = v8.getHeapStatistics();
  const statistics = jest
    .spyOn(v8, 'getHeapStatistics')
    .mockReturnValue({ ...heap, heap_size_limit: 4 * 1024 ** 2 });
  try {
    const reason: unknown = expect.stringContaining(
      'completed=0 reached=1 applyPeak=4098 cap=4096',
    );
    await expect(
      observeLinuxColdProcess(
        7,
        privateMountFixture('fd', false),
        ['/target'],
        { predictApplyPeak: true },
      ),
    ).rejects.toMatchObject({
      pid: null,
      refusals: [expect.objectContaining({ reason })],
    });
  } finally {
    statistics.mockRestore();
  }
});

it('retains both a global proc refusal and a census recheck refusal without PID attribution', async () => {
  const base = privateMountFixture('fd', false);
  let procReads = 0,
    entryReads = 0;
  const reason: unknown = expect.stringContaining(
    'Linux target census incomplete',
  );
  const refusals: unknown = expect.arrayContaining([
    expect.objectContaining({
      pid: null,
      reason: 'Proc process set changed during observation',
    }),
    expect.objectContaining({ pid: null, comm: null, reason }),
  ]);
  await expect(
    observeLinuxColdProcesses({
      uid: 1000,
      roots: ['/target'],
      io: {
        ...base,
        list: async (file) => {
          const names = await base.list(file);
          return file === '/proc' && ++procReads > 1 ? [...names, '8'] : names;
        },
        entry: async (file) => {
          const entry = await base.entry(file);
          return file === '/target/database' && ++entryReads > 1
            ? { ...entry, ino: entry.ino + 1n }
            : entry;
        },
      },
    }),
  ).rejects.toMatchObject({
    refusals,
  });
});

// Synthetic IO only: does not qualify native ext4 or a full --apply.
test('two-million-entry census completes inside its metadata memory and time budgets', async () => {
  const files = 100_000,
    groups = 20;
  const root = '/target/workspaces/installed-canopy-worktree/node_modules';
  const names = Array.from({ length: files }, (_, i) => String(i));
  const metadata = {
    dev: 2049n,
    ino: 1n,
    mode: 0o100600n,
    ctimeNs: 0n,
    mtimeNs: 0n,
  };
  let censused = 0,
    rechecked = 0;
  const io: LinuxColdIO = {
    entry: (file) => {
      const relative = file.slice(root.length + 1);
      const [group, leaf] = relative.split('/');
      return Promise.resolve({
        ...metadata,
        ino:
          file === root
            ? 1n
            : leaf === undefined
              ? BigInt(100 + Number(group))
              : BigInt(1000 + Number(group) * files + Number(leaf)),
        mode: file === root || leaf === undefined ? 0o040700n : metadata.mode,
      });
    },
    list: (file) =>
      Promise.resolve(
        file === root
          ? Array.from({ length: groups }, (_, i) => String(i))
          : names,
      ),
    pin: () => Promise.reject(new Error('not proc')),
    identity: () => Promise.reject(new Error('not proc')),
    text: () => Promise.reject(new Error('not proc')),
    link: () => Promise.reject(new Error('not proc')),
  };
  const started = performance.now();
  const before = process.memoryUsage().heapUsed;
  let peak = before;
  const census = await linuxColdMembership(
    io,
    [root],
    createLinuxColdPathMapper('10 0 8:1 / / rw - ext4 /dev/sda1 rw\n'),
    {
      onProgress: (phase, count) => {
        if (phase === 'census') censused = count;
        else rechecked = count;
        if (count % 100_000 === 0)
          peak = Math.max(peak, process.memoryUsage().heapUsed);
      },
    },
  );
  expect(
    census.object({ dev: 2049n, ino: BigInt(1000 + groups * files - 1) }),
  ).toBe(true);
  await census.recheck();
  const milliseconds = performance.now() - started;
  const heapGrowth = Math.max(peak, process.memoryUsage().heapUsed) - before;
  process.stderr.write(
    `CAN-6420 synthetic census: ${JSON.stringify({ censused, rechecked, milliseconds, heapGrowth })}\n`,
  );
  expect(censused).toBe(2_000_021);
  expect(rechecked).toBe(censused);
  // CAN-6420 complexity/budget guards, not performance evidence.
  expect(milliseconds).toBeLessThan(120_000);
  expect(heapGrowth).toBeLessThan(1.5 * 1024 ** 3);
}, 180_000);
