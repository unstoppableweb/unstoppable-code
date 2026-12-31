import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EnvironmentConfigFileStore } from '@canopy/core-runtime/node/user-environment';
import {
  CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES,
  CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION,
  type ConfigEnvironmentSaveParams,
} from '@canopy/protocol/canopy-core';
import { INTERFACE_RELAY_ALLOWLIST } from '../renderer-relay/interface-allowlist.generated';
import {
  daemonHost,
  daemonSession,
  mockDaemonModules,
  type FakeDaemonHost,
} from './daemon-script-actions-route-suite';
import type { EnvironmentDefinition } from '@canopy/desktop-shared';
import type * as CoreClient from '@canopy/core-client';
import type * as Outcome from '@canopy/core-client/outcome';
import type * as UserEnvironment from '@canopy/core-runtime/node/user-environment';
import type * as EnvironmentStore from '../../lib/user-environment-store';
import type * as EnvironmentRuntime from '../../lib/user-environment-runtime';
import type * as ConfigRoute from '../daemon-environment-config-route';
import type * as DaemonConnection from '../electron-daemon-connection';

type App = typeof CoreClient &
  typeof Outcome &
  typeof UserEnvironment &
  typeof EnvironmentStore &
  typeof EnvironmentRuntime &
  typeof ConfigRoute &
  typeof DaemonConnection;

const NOW = '2026-12-18T00:00:00.000Z';
const SECRET = { key: 'API_KEY', value: 'shh-secret', secret: true };
const sealed = (value: unknown): string =>
  Buffer.from(`enc:${JSON.stringify(value)}`).toString('base64');
const environment = (
  id: string,
  encryptedVariables: string,
): ConfigEnvironmentSaveParams['file']['data']['environments'][number] => ({
  id,
  name: id,
  parentId: id === 'overall' ? null : 'overall',
  isDefault: id === 'overall',
  ...(id === 'overall' && { defaultKind: 'overall' }),
  uiMode: 'key-value',
  encryptedVariables,
  createdAt: NOW,
  updatedAt: NOW,
});
const params = (
  ...environments: ReturnType<typeof environment>[]
): ConfigEnvironmentSaveParams => ({
  file: {
    version: 2,
    data: {
      environments,
      globalRuntimes: {
        canopy: 'overall',
        agent: 'overall',
        pipeline: 'overall',
      },
      workspaceAssignments: [],
    },
  },
  expectedGeneration: null,
});

export function registerDaemonEnvironmentConfigRouteGolden(): void {
  describe('saved environments', () => {
    const send = jest.fn<
      Promise<unknown>,
      [
        operation: string,
        params: ConfigEnvironmentSaveParams,
        options: { signal: AbortSignal; metadata: { deadlineAt: string } },
      ]
    >();
    const seedFamily = jest.fn(() => Promise.resolve());
    const session = (offers?: () => boolean): object =>
      daemonSession({ instruction: send }, offers);
    const load = async (): Promise<App> => ({
      ...(await import('@canopy/core-client')),
      ...(await import('@canopy/core-client/outcome')),
      ...(await import('@canopy/core-runtime/node/user-environment')),
      ...(await import('../../lib/user-environment-store')),
      ...(await import('../../lib/user-environment-runtime')),
      ...(await import('../daemon-environment-config-route')),
      ...(await import('../electron-daemon-connection')),
    });
    let app: App;
    let restore: () => void;
    let host: FakeDaemonHost;
    let root: string;
    let service: EnvironmentConfigFileStore;

    beforeAll(async () => {
      restore = mockDaemonModules(() => host, {
        '../../lib/linux-secret-service': () => ({
          getLinuxSecretServiceState: (): string => 'secure',
          getLinuxSecretServiceStateAsync: (): Promise<string> =>
            Promise.resolve('secure'),
        }),
        electron: () => ({
          app: { isReady: (): boolean => true },
          safeStorage: {
            isEncryptionAvailable: (): boolean => true,
            getSelectedStorageBackend: (): 'gnome_libsecret' | 'keychain' =>
              process.platform === 'linux' ? 'gnome_libsecret' : 'keychain',
            encryptString: (text: string): Buffer<ArrayBuffer> =>
              Buffer.from(`enc:${text}`),
            decryptString: (buffer: Buffer): string => {
              const text = buffer.toString();
              if (!text.startsWith('enc:')) throw new Error('Damaged.');
              return text.slice(4);
            },
          },
        }),
        '@canopy/execution-engine/canopy-paths': () => ({
          getEnvironmentConfigFilePath: (): string =>
            join(root, 'environments.json'),
          getLegacyEnvironmentConfigFilePath: (): string =>
            join(root, 'old', 'environments.json'),
          getInternalLegacySharedEnvironmentConfigFilePath: (): null => null,
          getUserEnvironmentFilePath: (): string => join(root, 'v1.json'),
        }),
        '../daemon-credential-route': () => ({
          daemonCredentialRoute: { seedFamily },
        }),
      });
      app = await load();
    });
    afterAll(() => restore());
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'environments-'));
      await mkdir(join(root, 'old'));
      service = app.createEnvironmentConfigFileStore({
        filePath: join(root, 'environments.json'),
        legacyDataFilePath: join(root, 'old', 'environments.json'),
        platform: { flushDirectory: () => Promise.resolve() },
      });
      host = daemonHost(() => session());
      seedFamily.mockClear();
      send
        .mockReset()
        .mockImplementation((_operation, saved) => service.save(saved));
    });
    afterEach(() => rm(root, { recursive: true, force: true }));

    const write = (path: string, value: unknown): Promise<void> =>
      writeFile(join(root, path), JSON.stringify(value));
    const saved = (): Promise<string> =>
      readFile(join(root, 'environments.json'), 'utf8');
    const start = (): Promise<unknown> =>
      service.save(
        params(
          environment('overall', sealed([SECRET])),
          environment('staging', sealed([{ key: 'STAGE', value: 'prod' }])),
        ),
      );
    const rename = async (name: string): Promise<unknown> => {
      const { data } = await app.readEnvironmentConfigView();
      return app.writeEnvironmentConfig({
        ...data,
        environments: data.environments.map((each) =>
          each.id === 'staging' ? { ...each, name } : each,
        ),
      });
    };
    const read = async (
      id: string,
    ): Promise<EnvironmentDefinition<string> | undefined> =>
      (await app.readEnvironmentConfig()).data.environments.find(
        (each) => each.id === id,
      );
    const refusal = (
      kind: ConstructorParameters<typeof app.CanopyClientError>[0]['kind'],
      message = 'refused',
      code?: `core.config.environment.${string}`,
    ): Error =>
      app.markCanopyAnswer(
        new app.CanopyClientError({
          kind,
          message,
          ...(code && { code }),
          retry: { kind: 'never' },
        }),
      );
    const unavailable = (details: object): object => ({
      payload: {
        kind: 'unavailable',
        code: 'core.config.environment.unavailable',
        details,
      },
    });
    const unknown = unavailable({ effects: 'unknown' });

    it('keep their secrets when they are edited, and never show them to the page', async () => {
      await start();
      const before = await saved();
      const { data } = await app.readEnvironmentConfigView();
      expect(JSON.stringify(data)).not.toContain(SECRET.value);
      const result = await rename('Renamed');
      expect(result).toMatchObject({ ok: true });
      expect(JSON.stringify(result)).not.toContain(SECRET.value);
      expect(await saved()).not.toBe(before);
      expect(await saved()).not.toContain(SECRET.value);
      expect(await read('staging')).toMatchObject({ name: 'Renamed' });
      expect((await read('overall'))?.variables).toEqual([SECRET]);
      expect(seedFamily).toHaveBeenCalledWith('user-environment-secrets');
      const [operation, sent, options] = send.mock.calls[0] ?? [];
      expect(operation).toBe(CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION);
      expect(sent?.expectedGeneration).toMatch(/^[0-9a-f]{64}$/);
      expect(Date.parse(options?.metadata.deadlineAt ?? '')).toBeGreaterThan(
        Date.now(),
      );
    });

    it('move over from both older files with their secrets, also when read twice at once', async () => {
      const { file } = params(
        environment('overall', sealed([SECRET])),
        environment('staging', sealed([])),
      );
      await write('old/environments.json', file);
      for (const { data } of await Promise.all([
        app.readEnvironmentConfig(),
        app.readEnvironmentConfig(),
      ]))
        expect(data.environments.slice(-2)).toMatchObject([
          { id: 'overall', variables: [SECRET] },
          { id: 'staging' },
        ]);
      expect(JSON.parse(await saved())).toMatchObject({ version: 2 });
      await expect(
        readFile(join(root, 'old', 'environments.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await read('staging')).toBeDefined();

      await rm(join(root, 'environments.json'));
      const oldest = [{ key: 'V1_KEY', value: 'v1-val' }];
      await write('v1.json', {
        version: 1,
        data: { uiMode: 'key-value', encrypted: sealed(oldest) },
      });
      const { data } = await app.readEnvironmentConfig();
      expect(data.environments[0]?.variables).toEqual(oldest);
      expect(JSON.parse(await saved())).toMatchObject({ version: 2 });
    });

    it('are not sent when they are too large or damaged', async () => {
      await expect(
        app.saveEnvironmentConfigInDaemon(
          params(
            environment(
              'overall',
              'A'.repeat(CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES + 4),
            ),
          ),
        ),
      ).rejects.toMatchObject({
        payload: {
          code: 'core.config.environment.tooLarge',
          details: { effects: 'none' },
        },
      });
      for (const damaged of ['not-b64!', 'YR==', 'AB=='])
        await expect(
          app.saveEnvironmentConfigInDaemon(
            params(environment('overall', damaged)),
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'invalid_argument', details: { effects: 'none' } },
        });
      expect(host.connect).not.toHaveBeenCalled();
    });

    it('are saved by the new background service after it replaced one that could not', async () => {
      await start();
      const old = daemonSession({ instruction: jest.fn() }, () => false);
      host.connect.mockResolvedValueOnce(old);
      await rename('Renamed');
      expect(host.adoptOwner).toHaveBeenCalledTimes(1);
      expect(old.close).toHaveBeenCalledTimes(1);
      expect(host.connect.mock.calls[1]?.[2]).toMatchObject({
        reprobe: true,
        replacing: [old],
      });
      expect(await read('staging')).toMatchObject({ name: 'Renamed' });
    });

    it.each<[string, () => unknown, () => object]>([
      [
        'has failed before',
        (): boolean => (host.latched = true),
        (): object => unavailable({ effects: 'none', reason: 'latched' }),
      ],
      [
        'cannot be reached',
        (): unknown =>
          host.connect.mockRejectedValue(new Error('No connection.')),
        (): object => unavailable({ effects: 'none' }),
      ],
      [
        'cannot save them',
        (): unknown => host.connect.mockResolvedValue(session(() => false)),
        (): object =>
          unavailable({ effects: 'none', reason: 'unsupported_operation' }),
      ],
      [
        'does not know this connection yet',
        (): unknown =>
          send.mockRejectedValue(
            refusal(
              'not_found',
              'This operation requires a live client lease on this connection.',
            ),
          ),
        (): object =>
          unavailable({ effects: 'none', reason: 'lease_unavailable' }),
      ],
      [
        'found other changes',
        (): unknown =>
          send.mockRejectedValue(
            refusal('conflict', undefined, 'core.config.environment.conflict'),
          ),
        (): { payload: { kind: string; code: string } } => ({
          payload: {
            kind: 'conflict',
            code: 'core.config.environment.conflict',
          },
        }),
      ],
      [
        'finds them too large',
        (): unknown =>
          send.mockRejectedValue(
            refusal(
              'invalid_argument',
              undefined,
              'core.config.environment.tooLarge',
            ),
          ),
        (): { payload: { kind: string; code: string } } => ({
          payload: {
            kind: 'invalid_argument',
            code: 'core.config.environment.tooLarge',
          },
        }),
      ],
      ...[
        ['ran out of time', (): Error => refusal('deadline_exceeded')] as const,
        [
          'dropped the connection',
          (): Error => refusal('not_found', 'The client lease expired.'),
        ] as const,
        [
          'moved the connection',
          (): Error =>
            refusal(
              'failed_precondition',
              'The client lease moved to another connection.',
            ),
        ] as const,
        [
          'does not know whether it saved',
          (): Error => refusal('unavailable', 'The outcome is unknown.'),
        ] as const,
        ['closed', (): Error => new Error('The connection was lost.')] as const,
        [
          'stops taking calls',
          (): CoreClient.CanopyClientError => app.electronDaemonRefusal(),
        ] as const,
      ].map(([name, error]): [string, () => unknown, () => object] => [
        name,
        () => send.mockImplementation(() => Promise.reject(error())),
        () => unknown,
      ]),
    ])(
      'say whether they may have been saved when the background service %s',
      async (_case, arrange, expected) => {
        await start();
        const before = await saved();
        arrange();
        await expect(rename('Renamed')).rejects.toMatchObject(expected());
        expect(await saved()).toBe(before);
      },
    );

    it('can be saved again after a save got no answer', async () => {
      const draft = params(environment('overall', sealed([SECRET])));
      const connection = session();
      host.connect.mockResolvedValue(connection);
      send.mockReturnValue(new Promise(() => undefined));
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
      try {
        const silent = expect(
          app.saveEnvironmentConfigInDaemon(draft),
        ).rejects.toMatchObject(unknown);
        for (let waits = 0; send.mock.calls.length === 0; waits += 1) {
          if (waits === 1_000_000) throw new Error('Nothing was sent');
          await new Promise((resolve) => setImmediate(resolve));
        }
        await jest.advanceTimersByTimeAsync(16_000);
        await silent;
      } finally {
        jest.useRealTimers();
      }
      expect(connection).toHaveProperty('close.mock.calls', []);
      send.mockImplementation((_operation, saved) => service.save(saved));
      await app.saveEnvironmentConfigInDaemon(draft);
      expect((await read('overall'))?.variables).toEqual([SECRET]);
    });

    it('reach running work once a save whose answer was lost turns out to have landed', async () => {
      await start();
      const refreshed = jest.fn(() => new Promise<void>(() => undefined));
      const stop = app.onEnvironmentConfigReconciledCommit(refreshed);
      const lost = new Error('The reply was lost.');
      try {
        send.mockImplementationOnce(async (_operation, saved) => {
          await service.save(saved);
          throw lost;
        });
        await expect(rename('Landed')).rejects.toMatchObject(unknown);
        expect(seedFamily).toHaveBeenCalledTimes(1);
        expect(refreshed).toHaveBeenCalledTimes(1);

        let late = (): Promise<unknown> => Promise.resolve();
        send.mockImplementationOnce((_operation, saved) => {
          late = (): Promise<unknown> => service.save(saved);
          return Promise.reject(lost);
        });
        await expect(rename('Late')).rejects.toMatchObject(unknown);
        expect(seedFamily).toHaveBeenCalledTimes(1);
        expect(refreshed).toHaveBeenCalledTimes(2);
        await late();
        app.invalidateUserEnvironmentInjectionCache();
        expect(
          app.resolveCodexRuntimeEnvironmentProfile({ runtime: 'canopy' })
            .environment,
        ).toMatchObject({ API_KEY: SECRET.value });
        expect(await read('staging')).toMatchObject({ name: 'Late' });
        expect(seedFamily).toHaveBeenCalledTimes(2);
        expect(refreshed).toHaveBeenCalledTimes(3);
        await expect(rename('Next')).resolves.toMatchObject({ ok: true });
      } finally {
        stop();
      }
    });

    it('cannot be saved by a page around the app', () => {
      for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST))
        expect(mode.instruction).not.toContain(
          CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION,
        );
    });
  });
}
