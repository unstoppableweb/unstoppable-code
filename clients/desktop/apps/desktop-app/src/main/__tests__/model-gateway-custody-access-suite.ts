import { z } from 'zod';
import { standIn } from '@canopy/core-runtime/platform/testing';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { safeStorage } from 'electron';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  createLegacyPatGenerationReader,
  decodeLocalModelGatewaySeed,
  parseLocalModelGatewayDocument,
  parseModelGatewayDocument,
} from '@canopy/core-runtime/node/vault';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  type ModelGatewayCustodyEvent,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonCredentialRoute,
  daemonCredentialRoute,
} from '../canopy-runtime/daemon-credential-route';
import {
  clearModelGatewayCredentialInDaemon,
  ModelGatewayCustodyRepairError,
  ModelGatewayCustodyUnavailableError,
  readModelGatewayCredentialStatusInDaemon,
  readModelGatewayDeviceInDaemon,
  resetModelGatewayCustodyAccessForTests,
  saveModelGatewayCredentialInDaemon,
  subscribeModelGatewayCustodyChanges,
  type ModelGatewayCustodyClient,
  type ModelGatewayCustodyRoute,
} from '../canopy-runtime/electron-daemon-model-gateway-custody-access';
import {
  readAccountModelGatewaySeed,
  readDeviceModelGatewaySeed,
  type ModelGatewaySeedRead,
} from '../lib/model-gateway-seed';
import {
  getLocalModelGatewayStorePath,
  getModelGatewayCredentialStorePath,
} from '../lib/paths';
import { SecureStorageOperationError } from '../lib/secure-storage-policy';

const containing = (text: string): unknown => expect.stringContaining(text);

const ACCOUNT_ID = 'account-1';
const ORGANIZATION_ID = '2c1f6f5e-8f0b-4c39-9a52-6a3d1c0f7b11';
const DEVICE_ORGANIZATION_ID = '7d0b8a3e-1f7c-4a3b-8e6f-0c9d2b5a4e21';
const URL_ONE = 'https://gateway.example.com';
const URL_TWO = 'https://other.example.com';
const updatedAt = '2026-12-01T00:00:00.000Z';

const seal = (key: string): string =>
  Buffer.from(`sealed:${key}`).toString('base64');
const decryptFailure = (retryable: boolean): SecureStorageOperationError =>
  new SecureStorageOperationError({
    version: 1,
    code: 'SECURE_STORAGE_DECRYPT_FAILED',
    operation: 'read',
    state: retryable ? 'locked' : 'secure',
    backend: null,
    retryable,
  });
function unseal(ciphertext: Buffer): string {
  const text = ciphertext.toString('utf8');
  if (!text.startsWith('sealed:')) throw decryptFailure(false);
  return text.slice('sealed:'.length);
}
const record = (
  encryptedApiKeyBase64: string,
  baseUrlAtSave = URL_ONE,
): Record<string, unknown> => ({
  accountId: ACCOUNT_ID,
  organizationId: ORGANIZATION_ID,
  encryptedApiKeyBase64,
  baseUrlAtSave,
  updatedAt,
});

export function registerModelGatewayCustodyAccessSuite(): void {
  describe('gateway keys saved by an older app', () => {
    let root = '';
    let accountFiles: string[] = [];
    let deviceFile = '';

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'gateway-seed-'));
      accountFiles = [
        join(root, 'secure', 'keys.json'),
        join(root, 'keys.json'),
      ];
      deviceFile = join(root, 'secure', 'device.json');
      await mkdir(join(root, 'secure'));
    });
    afterEach(() => rm(root, { recursive: true, force: true }));

    const readAccount = (decrypt = unseal): Promise<ModelGatewaySeedRead> =>
      readAccountModelGatewaySeed({ paths: accountFiles, decrypt });
    const readDevice = (decrypt = unseal): Promise<ModelGatewaySeedRead> =>
      readDeviceModelGatewaySeed({ paths: [deviceFile], decrypt });
    async function write(path: string, content: unknown): Promise<string> {
      const text =
        typeof content === 'string' ? content : JSON.stringify(content);
      await writeFile(path, text);
      return createHash('sha256').update(text).digest('hex');
    }
    async function moved(
      read: Promise<ModelGatewaySeedRead>,
      fence: string,
    ): Promise<string> {
      const seed = await read;
      if (seed.kind !== 'seed') throw new Error(JSON.stringify(seed));
      expect(seed.generation).toBe(fence);
      expect(seed.material).not.toContain('encryptedApiKeyBase64');
      return seed.material;
    }

    it('all move with their details, leaving out only one that can never be decrypted', async () => {
      const first = JSON.stringify([ACCOUNT_ID, ORGANIZATION_ID]);
      const second = JSON.stringify([
        ACCOUNT_ID,
        ORGANIZATION_ID,
        'gateway',
        'gw-2',
      ]);
      const lastError = 'Gateway returned HTTP 401.';
      const fence = await write(accountFiles[0], {
        version: 2,
        records: {
          [first]: {
            ...record(seal('one')),
            gatewayId: 'gw-1',
            validated: true,
          },
          [second]: { ...record(seal('two'), URL_TWO), lastError },
          unreadable: record('AAAA'),
        },
      });
      const identity = { brandId: 'canopy', build: 'test' };
      await expect(
        createLegacyPatGenerationReader({ identity, paths: accountFiles })(
          identity,
        ),
      ).resolves.toBe(fence);
      const owner = { accountId: ACCOUNT_ID, organizationId: ORGANIZATION_ID };
      expect(
        parseModelGatewayDocument(await moved(readAccount(), fence))?.records,
      ).toEqual({
        [first]: {
          ...owner,
          apiKey: 'one',
          baseUrlAtSave: URL_ONE,
          updatedAt,
          validated: true,
          gatewayId: 'gw-1',
        },
        [second]: {
          ...owner,
          apiKey: 'two',
          baseUrlAtSave: URL_TWO,
          updatedAt,
          lastError,
        },
      });
    });

    it('are found in the old folder only when the secure folder has none', async () => {
      const fence = await write(accountFiles[1], {
        version: 2,
        records: { slot: record(seal('old folder')) },
      });
      expect(await moved(readAccount(), fence)).toContain('old folder');
      await mkdir(accountFiles[0]);
      await expect(readAccount()).resolves.toEqual({
        kind: 'refused',
        reason: 'unreadable',
      });
    });

    it.each([
      ['without an owner', { version: 1, apiKeys: { x: 'y' } }],
      ['that are not JSON', '{"version":2,"records":'],
      [
        'with a malformed record',
        {
          version: 2,
          records: { good: record(seal('good')), bad: { accountId: 1 } },
        },
      ],
      ['with no version', { records: {} }],
    ])('start empty when the file has keys %s', async (_name, content) => {
      const fence = await write(accountFiles[0], content);
      const material = await moved(readAccount(), fence);
      expect(parseModelGatewayDocument(material)).not.toBeNull();
      expect(JSON.parse(material)).toEqual({ version: 2, records: {} });
    });

    it('on this device move with its settings, and a damaged file keeps its organization', async () => {
      const config = {
        displayName: 'Device gateway',
        baseUrl: `${URL_ONE}/v1`,
        models: [],
        enabled: false,
        onlyThisGateway: false,
        promptCachePassthrough: true,
        kind: 'litellm',
      };
      const key = (
        encryptedApiKeyBase64: string,
        baseUrlAtSave: string,
      ): {
        encryptedApiKeyBase64: string;
        baseUrlAtSave: string;
        updatedAt: string;
      } => ({
        encryptedApiKeyBase64,
        baseUrlAtSave,
        updatedAt,
      });
      const kept = {
        version: 1,
        conflictNotices: { [ACCOUNT_ID]: 'rev-1' },
        keptAccountGateway: {},
      };
      const fence = await write(deviceFile, {
        ...kept,
        organizationId: DEVICE_ORGANIZATION_ID.toUpperCase(),
        config,
        credentials: {
          [`${URL_ONE}/v1`]: {
            ...key(seal('device'), URL_ONE),
            validated: true,
          },
          [URL_TWO]: key('AAAA', URL_TWO),
          'not a url': key(seal('dropped'), 'not a url'),
        },
      });
      const decoded = decodeLocalModelGatewaySeed(
        await moved(readDevice(), fence),
      );
      expect(parseLocalModelGatewayDocument(decoded ?? '')).toEqual({
        ...kept,
        organizationId: DEVICE_ORGANIZATION_ID,
        config: { ...config, baseUrl: URL_ONE },
        credentials: {
          [URL_ONE]: {
            apiKey: 'device',
            baseUrlAtSave: URL_ONE,
            updatedAt,
            validated: true,
          },
        },
        lastCredentialVersion: updatedAt,
      });

      const damaged = {
        version: 1,
        organizationId: DEVICE_ORGANIZATION_ID,
        conflictNotices: 'not a record',
      };
      const damagedFence = await write(deviceFile, damaged);
      const material = await moved(readDevice(), damagedFence);
      expect(decodeLocalModelGatewaySeed(material)).not.toBeNull();
      expect(JSON.parse(material)).toEqual({
        ...damaged,
        credentials: {},
        conflictNotices: {},
        keptAccountGateway: {},
      });
      expect(JSON.parse(await readFile(deviceFile, 'utf8'))).toEqual(damaged);
    });

    it('stay where they are when the file is newer or the keychain is locked', async () => {
      await expect(readAccount()).resolves.toEqual({ kind: 'absent' });
      await expect(readDevice()).resolves.toEqual({ kind: 'absent' });
      const account = { version: 2, records: { slot: record(seal('k')) } };
      const device = {
        version: 1,
        organizationId: DEVICE_ORGANIZATION_ID,
        credentials: {
          [URL_ONE]: {
            encryptedApiKeyBase64: seal('d'),
            baseUrlAtSave: URL_ONE,
            updatedAt,
          },
        },
      };
      await write(accountFiles[0], account);
      await write(deviceFile, device);
      const retryable = { kind: 'refused', reason: 'retryable' };
      for (const error of [
        decryptFailure(true),
        new Error('Unable to decrypt'),
        Object.assign(new Error('locked'), {
          secureStorageFailure: {
            version: 1,
            code: 'SECURE_STORAGE_READ_UNAVAILABLE',
            operation: 'read',
            state: 'locked',
            backend: null,
            retryable: true,
          },
        }),
      ]) {
        const locked = (): never => {
          throw error;
        };
        await expect(readAccount(locked)).resolves.toEqual(retryable);
        await expect(readDevice(locked)).resolves.toEqual(retryable);
      }

      const newer = { kind: 'refused', reason: 'newerVersion' };
      await write(accountFiles[0], { ...account, version: 3 });
      await write(deviceFile, { ...device, version: 2 });
      await expect(readAccount()).resolves.toEqual(newer);
      await expect(readDevice()).resolves.toEqual(newer);
    });

    it('are sent once they can be read, and never over keys already moved', async () => {
      await write(accountFiles[0], {
        version: 2,
        records: { slot: record(seal('k')) },
      });
      let locked = true;
      const route = createDaemonCredentialRoute({
        familySeeds: [
          {
            family: 'model-gateway',
            read: (): Promise<ModelGatewaySeedRead> =>
              readAccount((ciphertext) => {
                if (locked) throw decryptFailure(true);
                return unseal(ciphertext);
              }),
          },
        ],
      });
      const { signal } = new AbortController();
      const instruction = jest.fn().mockResolvedValue({ outcome: 'seeded' });
      route.observe({
        signal,
        lease: { state: 'active' },
        client: { signal, manifest: { has: () => true }, instruction },
      });
      await route.seedFamily('model-gateway');
      expect(instruction).not.toHaveBeenCalled();
      locked = false;
      await route.seedFamily('model-gateway');
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction).toHaveBeenCalledWith(
        'core.vault.family.seed',
        expect.objectContaining({
          family: 'model-gateway',
          ifAbsent: true,
          material: containing('"apiKey":"k"'),
        }),
        expect.anything(),
      );
    });

    it('are sent from the real files of the account and this device', async () => {
      const sealed = safeStorage.encryptString('default').toString('base64');
      const files: [string, object][] = [
        [
          getModelGatewayCredentialStorePath(),
          { version: 2, records: { slot: record(sealed) } },
        ],
        [
          getLocalModelGatewayStorePath(),
          {
            version: 1,
            organizationId: DEVICE_ORGANIZATION_ID,
            credentials: {
              [URL_ONE]: {
                encryptedApiKeyBase64: sealed,
                baseUrlAtSave: URL_ONE,
                updatedAt,
              },
            },
          },
        ],
      ];
      const before = await Promise.all(
        files.map(([path]): Promise<Buffer | null> =>
          readFile(path).catch((error: unknown): null => {
            if (Reflect.get(Object(error), 'code') === 'ENOENT') return null;
            throw error;
          }),
        ),
      );
      const session = new AbortController();
      const { signal } = session;
      const instruction = jest.fn().mockResolvedValue({ outcome: 'seeded' });
      try {
        const generations: string[] = [];
        for (const [path, content] of files) {
          await mkdir(dirname(path), { recursive: true });
          generations.push(await write(path, content));
        }
        daemonCredentialRoute.observe({
          signal,
          lease: { state: 'active' },
          client: { signal, manifest: { has: () => true }, instruction },
        });
        const key = { apiKey: 'default', baseUrlAtSave: URL_ONE, updatedAt };
        const material = [
          {
            version: 2,
            records: {
              slot: {
                accountId: ACCOUNT_ID,
                organizationId: ORGANIZATION_ID,
                ...key,
              },
            },
          },
          {
            version: 1,
            organizationId: DEVICE_ORGANIZATION_ID,
            credentials: { [URL_ONE]: key },
            conflictNotices: {},
            keptAccountGateway: {},
          },
        ];
        const families = ['model-gateway', 'local-model-gateway'] as const;
        await daemonCredentialRoute.seed();
        for (const [index, family] of families.entries()) {
          const sent = instruction.mock.calls.filter(
            ([, params]: unknown[]) =>
              Reflect.get(Object(params), 'family') === family,
          );
          expect(sent).not.toHaveLength(0);
          for (const call of sent)
            expect(call).toEqual([
              'core.vault.family.seed',
              expect.objectContaining({
                family,
                ifAbsent: true,
                generation: generations[index],
                material: JSON.stringify(material[index]),
              }),
              expect.anything(),
            ]);
        }
      } finally {
        session.abort();
        for (const [index, [path]] of files.entries()) {
          const content = before[index];
          if (content) await writeFile(path, content);
          else await rm(path, { force: true });
        }
      }
    });
  });

  describe('gateway keys held by the background service', () => {
    const NOT_SEEDED = 'core.integration.modelGateway.notSeeded';
    const STATUS = {
      hasKey: true,
      maskedSuffix: 'gw_…1234',
      baseUrlAtSave: URL_ONE,
      keyForOtherUrl: false,
    };
    const owner = {
      expectedAccountId: ACCOUNT_ID,
      organizationId: ORGANIZATION_ID,
    };
    const query = jest.fn<Promise<unknown>, unknown[]>();
    const instruction = jest.fn<Promise<unknown>, unknown[]>();
    const openStream = jest.fn<Promise<unknown>, unknown[]>();
    let emit: (frame: unknown) => void = () => undefined;
    let steps: string[] = [];
    let latched = false;
    const client = standIn<ModelGatewayCustodyClient>({
      query,
      instruction,
      openStream,
      manifest: { has: () => true },
      identity: { runtimeId: 'runtime', daemonEpoch: 'epoch' },
    });
    const route: ModelGatewayCustodyRoute = {
      client: () => Promise.resolve(client),
      isLatched: () => latched,
      credentialRoute: {
        seedFamily: (family) => {
          steps.push(family);
          return Promise.resolve();
        },
      },
      admission: () => {
        steps.push('sign-in');
        return Promise.resolve(true);
      },
    };
    const refusal = (code: `core.${string}.${string}`): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'unavailable',
        code,
        message: 'Not yet.',
        retry: { kind: 'same_request' },
      });
    const status = (via = route): Promise<unknown> =>
      readModelGatewayCredentialStatusInDaemon(owner, via);
    const save = (): Promise<unknown> =>
      saveModelGatewayCredentialInDaemon(
        { ...owner, apiKey: 'gw_secret_key', baseUrl: URL_ONE },
        route,
      );
    const clear = (): Promise<unknown> =>
      clearModelGatewayCredentialInDaemon(
        { scope: 'gateway', ...owner },
        route,
      );
    const settle = (): Promise<void> =>
      new Promise((resolve) => {
        setImmediate(resolve);
      });

    beforeEach(() => {
      resetModelGatewayCustodyAccessForTests();
      for (const mock of [query, instruction, openStream]) mock.mockReset();
      openStream.mockImplementation(() =>
        Promise.resolve({
          onFrame: (listener: (frame: unknown) => void) => {
            emit = listener;
            return (): void => {
              emit = (): undefined => undefined;
            };
          },
          close: () => undefined,
        }),
      );
      steps = [];
      latched = false;
    });
    afterEach(() => {
      resetModelGatewayCustodyAccessForTests();
      jest.useRealTimers();
    });

    it.each([
      [NOT_SEEDED, ['model-gateway', 'local-model-gateway']],
      ['core.integration.modelGateway.accountChanged', ['sign-in']],
      ['core.integration.modelGatewayCredential.accountChanged', ['sign-in']],
    ] as const)(
      'are read after one repair for %s, and the problem is shown if it stays',
      async (code, repair) => {
        query
          .mockImplementationOnce((): Promise<never> => {
            steps.push('query');
            return Promise.reject(refusal(code));
          })
          .mockImplementationOnce((): Promise<typeof STATUS> => {
            steps.push('query');
            return Promise.resolve(STATUS);
          });
        await expect(status()).resolves.toEqual(STATUS);
        expect(steps).toEqual(['query', ...repair, 'query']);
        expect(query).toHaveBeenCalledTimes(2);
        expect(query.mock.calls[0]?.slice(0, 2)).toEqual([
          'core.integration.modelGateway.credential.status',
          owner,
        ]);
        expect(query.mock.calls[1]?.slice(0, 2)).toEqual(
          query.mock.calls[0]?.slice(0, 2),
        );

        steps = [];
        query.mockReset().mockRejectedValue(refusal(code));
        const shown = await status().catch((error: unknown) => error);
        expect(shown).toMatchObject({ payload: { code } });
        expect(steps).toEqual(repair);
        if (code === NOT_SEEDED) {
          expect(shown).toBeInstanceOf(ModelGatewayCustodyRepairError);
          expect(shown).toMatchObject({
            payload: { retry: { kind: 'never' } },
          });
        }
        expect(query).toHaveBeenCalledTimes(2);
      },
    );

    it('are unavailable, with no private path in the message, when the service is', async () => {
      const unreachable = {
        ...route,
        client: (): Promise<never> =>
          Promise.reject(new Error('connect ENOENT /private/tmp/daemon.sock')),
      };
      for (const attempt of [
        (): Promise<unknown> => status(unreachable),
        (): Promise<unknown> => status({ isLatched: () => false }),
        (): Promise<unknown> => {
          latched = true;
          return status();
        },
        save,
      ]) {
        const shown = await attempt().catch((error: unknown) => error);
        expect(shown).toBeInstanceOf(ModelGatewayCustodyUnavailableError);
        expect(shown).toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(String(shown)).not.toContain('daemon.sock');
      }
      expect(query).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();
      expect(steps).toEqual([]);
    });

    const SentOptionsSchema = z.object({
      metadata: z.object({ idempotencyKey: z.string() }),
    });
    it('are saved once when the reply is lost, and a refused save or lost removal is not repeated', async () => {
      const keys = (): unknown[] =>
        instruction.mock.calls.map((call) => {
          return SentOptionsSchema.parse(call[2]).metadata.idempotencyKey;
        });
      const used = new Set<unknown>();
      for (const lost of [
        new ModelGatewayCustodyUnavailableError(),
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The response was abandoned.',
          retry: { kind: 'same_idempotency_key' },
        }),
      ]) {
        instruction
          .mockReset()
          .mockRejectedValueOnce(lost)
          .mockResolvedValueOnce({ kind: 'saved' });
        await expect(save()).resolves.toEqual({ kind: 'saved' });
        const [first, second] = keys();
        expect(instruction).toHaveBeenCalledTimes(2);
        expect(first).toMatch(/^[0-9a-f-]{36}$/);
        expect(second).toBe(first);
        used.add(first);
      }
      expect(used.size).toBe(2);

      const unavailable = new ModelGatewayCustodyUnavailableError();
      instruction.mockReset().mockRejectedValue(unavailable);
      await expect(save()).rejects.toMatchObject({
        payload: { kind: 'unavailable', code: CANOPY_OUTCOME_UNKNOWN_CODE },
      });
      expect(instruction).toHaveBeenCalledTimes(2);
      instruction.mockClear();
      await expect(clear()).rejects.toBe(unavailable);
      expect(instruction).toHaveBeenCalledTimes(1);

      const policy = new CanopyOperationError({
        kind: 'permission_denied',
        code: 'core.integration.modelGatewayCredential.outsideAccountPolicy',
        message: 'AI gateway authorization is unavailable',
        retry: { kind: 'never' },
      });
      instruction.mockReset().mockRejectedValue(policy);
      await expect(save()).rejects.toBe(policy);
      expect(instruction).toHaveBeenCalledTimes(1);
    });

    it('detaches when subscription ends immediately and backs off failed opens despite rereads', async (): Promise<void> => {
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
      });
      const unsubscribe = jest.fn();
      const close = jest.fn();
      openStream
        .mockResolvedValueOnce({
          onFrame: (listener: (frame: unknown) => void): (() => void) => {
            listener({ kind: 'item', item: { family: 'model-gateway' } });
            listener({ kind: 'end', error: null });
            listener({ kind: 'item', item: { family: 'local-model-gateway' } });
            return unsubscribe;
          },
          close,
        })
        .mockRejectedValue(new ModelGatewayCustodyUnavailableError());
      query.mockResolvedValue({
        organizationId: DEVICE_ORGANIZATION_ID,
        gateway: null,
        gatewayKind: null,
        revision: 'absent',
        endpointHosts: [],
      });
      const read = (): Promise<unknown> =>
        readModelGatewayDeviceInDaemon({}, route);
      const heard: ModelGatewayCustodyEvent[] = [];
      const rereads: Promise<unknown>[] = [];
      subscribeModelGatewayCustodyChanges((event): void => {
        heard.push(event);
        if (heard.length === 3) rereads.push(read());
      }, route);
      await settle();
      await Promise.all(rereads);
      expect(heard).toEqual([
        { family: null },
        { family: 'model-gateway' },
        { family: null },
      ]);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(1);
      for (const [index, delay] of [2_000, 5_000, 15_000].entries()) {
        await read();
        jest.advanceTimersByTime(delay - 1);
        await read();
        await settle();
        expect(query).toHaveBeenCalledTimes(3 + 2 * index);
        expect(openStream).toHaveBeenCalledTimes(index + 1);
        jest.advanceTimersByTime(1);
        await settle();
        expect(openStream).toHaveBeenCalledTimes(index + 2);
      }
    });

    it('show the current device gateway after every change, including while updates are interrupted', async () => {
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
      });
      let revision = 0;
      query.mockImplementation(() =>
        Promise.resolve({
          organizationId: DEVICE_ORGANIZATION_ID,
          gateway: null,
          gatewayKind: null,
          revision: `r${revision}`,
          endpointHosts: [],
        }),
      );
      const shown = async (): Promise<string> => {
        const device = await readModelGatewayDeviceInDaemon({}, route);
        return device.revision;
      };
      const heard: ModelGatewayCustodyEvent[] = [];
      subscribeModelGatewayCustodyChanges(() => {
        throw new Error('A broken listener');
      }, route);
      const onEnd: Promise<string>[] = [];
      subscribeModelGatewayCustodyChanges((change): void => {
        heard.push(change);
        if (change.family === null && heard.length === 4) onEnd.push(shown());
      }, route);
      await settle();
      expect(await shown()).toBe('r0');
      revision = 1;
      expect(await shown()).toBe('r0');
      emit({ kind: 'item', item: { family: 'local-model-gateway' } });
      expect(await shown()).toBe('r1');
      revision = 2;
      instruction.mockResolvedValueOnce({ cleared: true });
      await clear();
      expect(await shown()).toBe('r2');
      revision = 3;
      emit({ kind: 'item', item: { family: 'model-gateway' } });
      expect(await shown()).toBe('r2');

      for (const [delay, steadyFor] of [
        [2_000, 0],
        [5_000, 0],
        [15_000, 0],
        [2_000, 30_000],
      ]) {
        jest.advanceTimersByTime(steadyFor);
        const opens = openStream.mock.calls.length;
        emit({ kind: 'end', error: null });
        await Promise.all(onEnd);
        expect(onEnd).toHaveLength(1);
        expect(openStream).toHaveBeenCalledTimes(opens);
        for (let read = 0; read < 3; read += 1) {
          revision += 1;
          expect(await shown()).toBe(`r${revision}`);
        }
        jest.advanceTimersByTime(delay - 1);
        await settle();
        expect(openStream).toHaveBeenCalledTimes(opens);
        jest.advanceTimersByTime(1);
        await settle();
        expect(openStream).toHaveBeenCalledTimes(opens + 1);
      }
      expect(heard.slice(0, 5)).toEqual([
        { family: null },
        { family: 'local-model-gateway' },
        { family: 'model-gateway' },
        { family: null },
        { family: null },
      ]);
    });
  });
}
