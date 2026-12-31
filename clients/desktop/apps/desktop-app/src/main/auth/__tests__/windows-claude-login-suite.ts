import type * as ChildProcess from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type * as Os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as HostPlatform from '@canopy/core-platform/host-platform';
import { FakeCredentialManager } from '../../../../../../packages/core-runtime/src/node/agent/provider-auth/__tests__/fake-credential-manager';
import type * as ConfigPaths from '../../pipelines/config-paths';
import type * as ClaudeCredentials from '../claude-oauth-credentials';

type Finished = (error: Error | null, stdout: string, stderr: string) => void;

const MOCKED = [
  'node:child_process',
  'node:os',
  '@canopy/core-platform/host-platform',
  '../../pipelines/config-paths',
];
const VARIABLES = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'];
const TIER = 'default_claude_max_20x';
const login = (accessToken: string, padding = 0): string =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken,
      subscriptionType: 'max',
      rateLimitTier: TIER,
    },
    mcpOAuth: { other: 'x'.repeat(padding) },
  });
const found = (accessToken: string): object => ({
  status: 'success',
  credentials: { accessToken, subscriptionType: 'max', rateLimitTier: TIER },
});
const notFound = (reason: string): object => ({
  status: 'failure',
  reason,
  source: 'credential_store',
});

export function registerWindowsClaudeLoginSuite(): void {
  describe('a Claude login kept in Windows Credential Manager', () => {
    let root: string;
    let store: FakeCredentialManager;
    let reader: typeof ClaudeCredentials;
    const variables = new Map<string, string | undefined>();

    const setSwitch = (on: boolean): Promise<void> =>
      writeFile(
        join(root, '.claude.json'),
        JSON.stringify({
          cachedGrowthBookFeatures: { tengu_windows_credman: on },
        }),
      );
    const saveFile = (text: string): Promise<void> =>
      writeFile(join(root, '.claude', '.credentials.json'), text);

    beforeAll(async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('node:child_process', () => ({
          ...jest.requireActual<typeof ChildProcess>('node:child_process'),
          execFile: (
            file: string,
            args: readonly string[],
            _options: object,
            finished: Finished,
          ): void => {
            expect(file).toBe(
              'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
            );
            store.powershell(args).then(
              (stdout) => finished(null, stdout, ''),
              (error: Error) => finished(error, '', ''),
            );
          },
        }));
        jest.doMock('node:os', () => ({
          ...jest.requireActual<typeof Os>('node:os'),
          homedir: (): string => root,
        }));
        jest.doMock('@canopy/core-platform/host-platform', () => ({
          ...jest.requireActual<typeof HostPlatform>(
            '@canopy/core-platform/host-platform',
          ),
          hostOperatingSystem: (): 'win32' => 'win32',
        }));
        jest.doMock('../../pipelines/config-paths', () => ({
          ...jest.requireActual<typeof ConfigPaths>(
            '../../pipelines/config-paths',
          ),
          getEnhancedEnv: (): Record<string, string> => ({
            SystemRoot: 'C:\\Windows',
            USERPROFILE: root,
            USERNAME: 'person',
          }),
        }));
        reader = await import('../claude-oauth-credentials');
      });
    });

    afterAll(() => {
      for (const name of MOCKED) jest.dontMock(name);
    });

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'c10760-'));
      await mkdir(join(root, '.claude'));
      store = new FakeCredentialManager();
      for (const name of VARIABLES) {
        variables.set(name, process.env[name]);
        delete process.env[name];
      }
    });

    afterEach(async () => {
      for (const [name, value] of variables)
        if (value !== undefined) process.env[name] = value;
      await rm(root, { recursive: true, force: true });
    });

    it.each<[string, object, () => Promise<void> | void]>([
      ['in one entry', found('entry'), (): void => store.save(login('entry'))],
      [
        'split over several entries',
        found('entry'),
        (): void => store.saveSplit(login('entry', 4_000)),
      ],
      [
        'while an older login file is still there',
        found('entry'),
        async (): Promise<void> => {
          await saveFile(login('file'));
          store.save(login('entry'));
        },
      ],
      [
        'only in the login file',
        found('file'),
        (): Promise<void> => saveFile(login('file')),
      ],
      [
        'in both, with the switch off',
        found('file'),
        async (): Promise<void> => {
          await setSwitch(false);
          await saveFile(login('file'));
          store.save(login('entry'));
        },
      ],
      ['nowhere', notFound('credential_not_found'), (): void => undefined],
      [
        'where it cannot be read, whatever the file says',
        notFound('credential_read_failed'),
        async (): Promise<void> => {
          await saveFile(login('file'));
          store.onEntryRead = (): Promise<void> =>
            Promise.reject(new Error('CredRead failed with Windows error 5'));
        },
      ],
    ])('is looked for by the app: %s', async (_case, expected, prepare) => {
      await setSwitch(true);
      await prepare();
      await expect(reader.readClaudeOauthCredentialsResult()).resolves.toEqual(
        expected,
      );
    });
  });
}
