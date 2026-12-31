import type * as FsPromises from 'node:fs/promises';
import {
  type CanopyOwnedDaemonChildren,
  createCanopyDaemonHostLaunch,
} from '../daemon-host';

type Spawn = CanopyOwnedDaemonChildren['spawn'];

jest.mock('node:fs/promises', () => ({
  ...jest.requireActual<typeof FsPromises>('node:fs/promises'),
  lstat: (): Promise<{
    isDirectory: () => boolean;
    dev: number;
    ino: number;
  }> => Promise.resolve({ isDirectory: () => true, dev: 1, ino: 1 }),
  realpath: (file: string): Promise<string> => Promise.resolve(file),
}));

type Platform = 'darwin' | 'win32' | 'linux';

async function launchedEnvironment(
  platform: Platform,
  environmentSource: Readonly<Record<string, string | undefined>>,
): Promise<Readonly<Record<string, string>>> {
  const root = platform === 'win32' ? 'C:\\canopy' : '/canopy';
  const executable = `${root}-core`;
  const spawn = jest.fn<ReturnType<Spawn>, Parameters<Spawn>>(() =>
    Promise.resolve({
      pid: 1,
      exited: new Promise<never>(() => undefined),
      commit: () => undefined,
      terminate: () => Promise.resolve(),
    }),
  );
  const launch = createCanopyDaemonHostLaunch({
    dataRoot: root,
    runtimeMode: 'prod',
    executable,
    platform,
    supervision: {
      childEnvironment: () => ({}),
      inspectProcess: () => Promise.resolve({ state: 'absent' }),
    },
    ownedChildren: { spawn },
    environmentSource,
    prepareRuntime: () => Promise.resolve(),
    expectedEndpoint: { kind: 'socket', path: `${root}/core.sock` },
    verifyPrivateFile: () => Promise.resolve(),
  });
  await launch.ports.supervisor.spawnDaemon({
    executable,
    args: [],
    signal: new AbortController().signal,
  });
  const request = spawn.mock.calls[0]?.[0];
  if (!request) throw new Error('The daemon was not started.');
  return request.environment;
}

describe('daemon launch environment', () => {
  it.each([
    ['darwin', 'XDG_DATA_HOME', '/Volumes/data/share'],
    ['win32', 'XDG_DATA_HOME', 'D:\\data\\share'],
    ['win32', 'Xdg_Data_Home', 'D:\\data\\share'],
  ] as const)(
    'on %s passes %s on, so a moved OpenCode data folder is found',
    async (platform, key, value) => {
      expect(await launchedEnvironment(platform, { [key]: value })).toEqual({
        XDG_DATA_HOME: value,
      });
    },
  );

  it.each([
    ['a relative path', 'darwin', { XDG_DATA_HOME: 'share' }],
    ['an empty value', 'darwin', { XDG_DATA_HOME: ' ' }],
    ['a control character', 'darwin', { XDG_DATA_HOME: '/data\u0007' }],
    [
      'two different spellings',
      'win32',
      { XDG_DATA_HOME: 'C:\\a', xdg_data_home: 'C:\\b' },
    ],
  ] as const)('leaves out %s', async (_case, platform, source) => {
    expect(await launchedEnvironment(platform, source)).toEqual({});
  });

  it.each(['darwin', 'win32', 'linux'] as const)(
    'on %s passes a moved Claude Desktop data folder on',
    async (platform) => {
      const value = platform === 'win32' ? 'D:\\claude' : '/data/claude';
      expect(
        await launchedEnvironment(platform, {
          CANOPY_CLAUDE_DESKTOP_DATA_DIR: value,
        }),
      ).toEqual({ CANOPY_CLAUDE_DESKTOP_DATA_DIR: value });
    },
  );

  it.each(['darwin', 'win32', 'linux'] as const)(
    "on %s passes the proxy and Node's extra certificates on, and no other name of the shell",
    async (platform) => {
      const passed = {
        HTTPS_PROXY: 'http://proxy.example.test:3128',
        NO_PROXY: 'internal.example.test',
        NODE_EXTRA_CA_CERTS:
          platform === 'win32' ? 'C:\\company.pem' : '/etc/company.pem',
      };
      expect(
        await launchedEnvironment(platform, {
          ...passed,
          SSH_AUTH_SOCK: '/tmp/agent.sock',
          SSL_CERT_FILE: '/etc/ssl/company.pem',
          SSL_CERT_DIR: '/etc/ssl/company',
          AWS_PROFILE: 'work',
          AWS_SECRET_ACCESS_KEY: 'canary',
        }),
      ).toEqual(passed);
    },
  );

  it('leaves the Linux value to the platform environment', async () => {
    expect(
      await launchedEnvironment('linux', { XDG_DATA_HOME: '/data' }),
    ).toEqual({});
  });
});
