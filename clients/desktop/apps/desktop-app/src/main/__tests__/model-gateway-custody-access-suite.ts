import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  LOCAL_MODEL_GATEWAY_FAMILY_ROW,
  MODEL_GATEWAY_FAMILY_ROW,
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
  type DaemonCredentialSession,
} from '../canopy-runtime/daemon-credential-route';
import type * as CoreRuntimeModule from '@canopy/core-runtime';
import type * as DaemonCredentialRouteModule from '../canopy-runtime/daemon-credential-route';
import type * as CustodyAccessModule from '../canopy-runtime/electron-daemon-model-gateway-custody-access';
import type * as ModelGatewaySeedModule from '../lib/model-gateway-seed';
import {
  ModelGatewayCustodyRepairError,
  ModelGatewayCustodyUnavailableError,
  clearModelGatewayCredentialInDaemon,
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
import { getModelGatewayCredentialStorePath } from '../lib/paths';
import { SecureStorageOperationError } from '../lib/secure-storage-policy';
import { safeStorage } from 'electron';

const ACCOUNT_ID = 'account-1';
const ORGANIZATION_ID = '2c1f6f5e-8f0b-4c39-9a52-6a3d1c0f7b11';
const DEVICE_ORGANIZATION_ID = '7d0b8a3e-1f7c-4a3b-8e6f-0c9d2b5a4e21';
const URL_ONE = 'https://gateway.example.com';
const URL_TWO = 'https://other.example.com';
const IDENTITY = { brandId: 'canopy', build: 'test' };

const sha256 = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');

const seal = (key: string): string =>
  Buffer.from(`sealed:${key}`, 'utf8').toString('base64');
function unsealed(ciphertext: Buffer): string {
  const text = ciphertext.toString('utf8');
  if (!text.startsWith('sealed:')) throw decryptFailure(false);
  return text.slice('sealed:'.length);
}

function decryptFailure(retryable: boolean): SecureStorageOperationError {
  return new SecureStorageOperationError({
    version: 1,
    code: 'SECURE_STORAGE_DECRYPT_FAILED',
    operation: 'read',
    state: retryable ? 'locked' : 'secure',
    backend: null,
    retryable,
  });
}

function accountRecord(
  key: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    accountId: ACCOUNT_ID,
    organizationId: ORGANIZATION_ID,
    encryptedApiKeyBase64: seal(key),
    baseUrlAtSave: URL_ONE,
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  };
}

function seedOf(read: ModelGatewaySeedRead): {
  material: string;
  generation: string;
} {
  if (read.kind !== 'seed') throw new Error(`No seed: ${JSON.stringify(read)}`);
  return read;
}

function custodyError(
  code: `core.${string}.${string}`,
  retry: { kind: 'same_request' } | { kind: 'never' } = {
    kind: 'same_request',
  },
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code,
    message: 'The AI gateway keys have not been moved to this core yet.',
    retry,
  });
}

const NOT_SEEDED = 'core.integration.modelGateway.notSeeded';
const STATUS = {
  hasKey: true,
  maskedSuffix: 'gw_…1234',
  baseUrlAtSave: URL_ONE,
  keyForOtherUrl: false,
};
const SAVED = { kind: 'saved' };

function sentKey(call: readonly unknown[] | undefined): unknown {
  const options: unknown = call?.[2];
  if (typeof options !== 'object' || options === null) return undefined;
  const metadata: unknown = Reflect.get(options, 'metadata');
  return typeof metadata === 'object' && metadata !== null
    ? Reflect.get(metadata, 'idempotencyKey')
    : undefined;
}

const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

interface FakeClient extends ModelGatewayCustodyClient {
  readonly queryMock: jest.Mock<Promise<unknown>, unknown[]>;
  readonly instructionMock: jest.Mock<Promise<unknown>, unknown[]>;
  readonly openStreamMock: jest.Mock<Promise<unknown>, unknown[]>;
  emit(frame: unknown): void;
}

function fakeClient(): FakeClient {
  const queryMock = jest.fn<Promise<unknown>, unknown[]>();
  const instructionMock = jest.fn<Promise<unknown>, unknown[]>();
  let frames: ((frame: unknown) => void) | null = null;
  const openStreamMock = jest.fn<Promise<unknown>, unknown[]>(() =>
    Promise.resolve({
      onFrame: (listener: (frame: unknown) => void): (() => void) => {
        frames = listener;
        return (): void => {
          frames = null;
        };
      },
      close: jest.fn(),
    }),
  );
  const client = {
    query: queryMock,
    instruction: instructionMock,
    openStream: openStreamMock,
    manifest: { has: (): boolean => true },
    identity: { runtimeId: 'runtime', daemonEpoch: 'epoch' },
    queryMock,
    instructionMock,
    openStreamMock,
    emit: (frame: unknown): void => frames?.(frame),
  };
  return client as unknown as FakeClient;
}

export function registerModelGatewayCustodyAccessSuite(): void {
  describe('gateway custody seed readers (CAN-10598 G-2b)', () => {
    let root: string;
    let accountFile: string;
    let legacyAccountFile: string;
    let deviceFile: string;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'gateway-seed-'));
      await mkdir(join(root, 'secure-storage'), { recursive: true });
      accountFile = join(
        root,
        'secure-storage',
        'model-gateway-credentials.json',
      );
      legacyAccountFile = join(root, 'model-gateway-credentials.json');
      deviceFile = join(root, 'secure-storage', 'local-model-gateway.json');
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const readAccount = (
      decrypt: (ciphertext: Buffer) => string = unsealed,
    ): Promise<ModelGatewaySeedRead> =>
      readAccountModelGatewaySeed({
        paths: [accountFile, legacyAccountFile],
        decrypt,
      });
    const readDevice = (
      decrypt: (ciphertext: Buffer) => string = unsealed,
    ): Promise<ModelGatewaySeedRead> =>
      readDeviceModelGatewaySeed({ paths: [deviceFile], decrypt });

    it('seeds a v2 account file with every key decrypted, fenced to the bytes the daemon hashes', async () => {
      const bytes = Buffer.from(
        JSON.stringify({
          version: 2,
          records: {
            [JSON.stringify([ACCOUNT_ID, ORGANIZATION_ID])]: accountRecord(
              'gw_key_one',
              { gatewayId: 'gw-1', validated: true },
            ),
            [JSON.stringify([ACCOUNT_ID, ORGANIZATION_ID, 'gateway', 'gw-2'])]:
              accountRecord('gw_key_two', {
                baseUrlAtSave: URL_TWO,
                lastError: 'Gateway returned HTTP 401.',
              }),
          },
        }),
      );
      await writeFile(accountFile, bytes);
      const seed = seedOf(await readAccount());
      const daemonGeneration = await createLegacyPatGenerationReader({
        identity: IDENTITY,
        paths: [accountFile, legacyAccountFile],
      })(IDENTITY);
      expect(seed.generation).toBe(sha256(bytes));
      expect(seed.generation).toBe(daemonGeneration);
      expect(seed.material).not.toContain('encryptedApiKeyBase64');
      const document = parseModelGatewayDocument(seed.material);
      expect(document?.records).toEqual({
        [JSON.stringify([ACCOUNT_ID, ORGANIZATION_ID])]: {
          accountId: ACCOUNT_ID,
          organizationId: ORGANIZATION_ID,
          apiKey: 'gw_key_one',
          baseUrlAtSave: URL_ONE,
          updatedAt: '2026-12-01T00:00:00.000Z',
          validated: true,
          gatewayId: 'gw-1',
        },
        [JSON.stringify([ACCOUNT_ID, ORGANIZATION_ID, 'gateway', 'gw-2'])]: {
          accountId: ACCOUNT_ID,
          organizationId: ORGANIZATION_ID,
          apiKey: 'gw_key_two',
          baseUrlAtSave: URL_TWO,
          updatedAt: '2026-12-01T00:00:00.000Z',
          lastError: 'Gateway returned HTTP 401.',
        },
      });
    });

    it('reads the data root file only when the secure folder has none, as the daemon does', async () => {
      const bytes = Buffer.from(
        JSON.stringify({
          version: 2,
          records: { slot: accountRecord('gw_legacy_root') },
        }),
      );
      await writeFile(legacyAccountFile, bytes);
      const seed = seedOf(await readAccount());
      expect(seed.generation).toBe(sha256(bytes));
      expect(
        parseModelGatewayDocument(seed.material)?.records.slot?.apiKey,
      ).toBe('gw_legacy_root');
      expect(
        await readAccountModelGatewaySeed({ paths: [accountFile] }),
      ).toEqual({ kind: 'absent' });
    });

    it.each([
      [
        'an ownerless v1 file',
        JSON.stringify({ version: 1, apiKeys: { x: 'y' } }),
      ],
      ['bytes that are not JSON', '{"version":2,"records":'],
      [
        'a v2 file with a malformed record',
        JSON.stringify({
          version: 2,
          records: { good: accountRecord('gw_good'), bad: { accountId: 1 } },
        }),
      ],
      ['a file with no version', JSON.stringify({ records: {} })],
    ])('seeds an empty v2 document fenced to %s', async (_name, text) => {
      const bytes = Buffer.from(text);
      await writeFile(accountFile, bytes);
      const seed = seedOf(await readAccount());
      expect(JSON.parse(seed.material)).toEqual({ version: 2, records: {} });
      expect(parseModelGatewayDocument(seed.material)).not.toBeNull();
      expect(seed.generation).toBe(sha256(bytes));
    });

    it("never seeds a newer writer's account file", async () => {
      await writeFile(
        accountFile,
        JSON.stringify({ version: 3, records: { slot: accountRecord('k') } }),
      );
      expect(await readAccount()).toEqual({
        kind: 'refused',
        reason: 'newerVersion',
      });
    });

    it('leaves out a record whose ciphertext can never decrypt', async () => {
      await writeFile(
        accountFile,
        JSON.stringify({
          version: 2,
          records: {
            kept: accountRecord('gw_kept'),
            bad: { ...accountRecord('x'), encryptedApiKeyBase64: 'AAAA' },
          },
        }),
      );
      const document = parseModelGatewayDocument(
        seedOf(await readAccount()).material,
      );
      expect(Object.keys(document?.records ?? {})).toEqual(['kept']);
    });

    it.each([
      [
        'a locked keychain',
        (): never => {
          throw decryptFailure(true);
        },
      ],
      [
        'an unclassified decrypt throw',
        (): never => {
          throw new Error('Unable to decrypt');
        },
      ],
      [
        'a secure storage read failure',
        (): never => {
          throw Object.assign(new Error('locked'), {
            secureStorageFailure: {
              version: 1,
              code: 'SECURE_STORAGE_READ_UNAVAILABLE',
              operation: 'read',
              state: 'locked',
              backend: null,
              retryable: true,
            },
          });
        },
      ],
    ])('seeds nothing of either family after %s', async (_name, decrypt) => {
      await writeFile(
        accountFile,
        JSON.stringify({ version: 2, records: { slot: accountRecord('k') } }),
      );
      await writeFile(
        deviceFile,
        JSON.stringify({
          version: 1,
          organizationId: DEVICE_ORGANIZATION_ID,
          credentials: {
            [URL_ONE]: {
              encryptedApiKeyBase64: seal('d'),
              baseUrlAtSave: URL_ONE,
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          },
        }),
      );
      const refused = { kind: 'refused', reason: 'retryable' };
      expect(await readAccount(decrypt)).toEqual(refused);
      expect(await readDevice(decrypt)).toEqual(refused);
    });

    it('seeds nothing from a file it cannot read, and stops the lookup there', async () => {
      await mkdir(accountFile);
      await writeFile(
        legacyAccountFile,
        JSON.stringify({ version: 2, records: {} }),
      );
      expect(await readAccount()).toEqual({
        kind: 'refused',
        reason: 'unreadable',
      });
      expect(
        await readAccountModelGatewaySeed({ paths: [join(root, 'none')] }),
      ).toEqual({ kind: 'absent' });
    });

    it('seeds the device file as main reads it, with its keys decrypted', async () => {
      const config = {
        displayName: 'Device gateway',
        baseUrl: `${URL_ONE}/v1`,
        models: [],
        enabled: false,
        onlyThisGateway: false,
        promptCachePassthrough: true,
        kind: 'litellm',
      };
      const bytes = Buffer.from(
        JSON.stringify({
          version: 1,
          organizationId: DEVICE_ORGANIZATION_ID.toUpperCase(),
          config,
          credentials: {
            [`${URL_ONE}/v1`]: {
              encryptedApiKeyBase64: seal('gw_device_key'),
              baseUrlAtSave: URL_ONE,
              updatedAt: '2026-12-02T00:00:00.000Z',
              validated: true,
            },
            [URL_TWO]: {
              encryptedApiKeyBase64: 'AAAA',
              baseUrlAtSave: URL_TWO,
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
            'not a url': {
              encryptedApiKeyBase64: seal('dropped'),
              baseUrlAtSave: 'not a url',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          },
          conflictNotices: { [ACCOUNT_ID]: 'rev-1' },
          keptAccountGateway: {},
        }),
      );
      await writeFile(deviceFile, bytes);
      const seed = seedOf(await readDevice());
      expect(seed.generation).toBe(sha256(bytes));
      expect(seed.material).not.toContain('encryptedApiKeyBase64');
      const decoded = decodeLocalModelGatewaySeed(seed.material);
      expect(decoded).not.toBeNull();
      const document = parseLocalModelGatewayDocument(decoded ?? '');
      expect(document).toEqual({
        version: 1,
        organizationId: DEVICE_ORGANIZATION_ID,
        config: { ...config, baseUrl: URL_ONE },
        credentials: {
          [URL_ONE]: {
            apiKey: 'gw_device_key',
            baseUrlAtSave: URL_ONE,
            updatedAt: '2026-12-02T00:00:00.000Z',
            validated: true,
          },
        },
        conflictNotices: { [ACCOUNT_ID]: 'rev-1' },
        keptAccountGateway: {},
        lastCredentialVersion: '2026-12-02T00:00:00.000Z',
      });
    });

    it('seeds a corrupt device file as an empty document under the organization id it salvages', async () => {
      const bytes = Buffer.from(
        JSON.stringify({
          version: 1,
          organizationId: DEVICE_ORGANIZATION_ID,
          conflictNotices: 'not a record',
        }),
      );
      await writeFile(deviceFile, bytes);
      const seed = seedOf(await readDevice());
      expect(seed.generation).toBe(sha256(bytes));
      expect(JSON.parse(seed.material)).toEqual({
        version: 1,
        organizationId: DEVICE_ORGANIZATION_ID,
        credentials: {},
        conflictNotices: {},
        keptAccountGateway: {},
      });
      expect(decodeLocalModelGatewaySeed(seed.material)).not.toBeNull();
      expect(await readFile(deviceFile)).toEqual(bytes);
    });

    it("never seeds a newer writer's device file, and reads none that is missing", async () => {
      await writeFile(
        deviceFile,
        JSON.stringify({ version: 2, organizationId: DEVICE_ORGANIZATION_ID }),
      );
      expect(await readDevice()).toEqual({
        kind: 'refused',
        reason: 'newerVersion',
      });
      await rm(deviceFile);
      expect(await readDevice()).toEqual({ kind: 'absent' });
    });

    it("reads main's own account store file with main's cipher by default", async () => {
      const path = getModelGatewayCredentialStorePath();
      const before = await readFile(path).catch(() => null);
      const sealedKey = safeStorage
        .encryptString('gw_default_path')
        .toString('base64');
      const bytes = Buffer.from(
        JSON.stringify({
          version: 2,
          records: {
            slot: { ...accountRecord('x'), encryptedApiKeyBase64: sealedKey },
          },
        }),
      );
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, bytes);
        const seed = seedOf(await readAccountModelGatewaySeed());
        expect(seed.generation).toBe(sha256(bytes));
        expect(
          parseModelGatewayDocument(seed.material)?.records.slot?.apiKey,
        ).toBe('gw_default_path');
      } finally {
        if (before) await writeFile(path, before);
        else await rm(path, { force: true });
      }
    });

    it('sends a family seed unsealed and create-only, and nothing for a refused read', async () => {
      await writeFile(
        accountFile,
        JSON.stringify({ version: 2, records: { slot: accountRecord('k') } }),
      );
      let decrypt: (ciphertext: Buffer) => string = (): never => {
        throw decryptFailure(true);
      };
      const route = createDaemonCredentialRoute({
        familySeeds: [
          {
            family: 'model-gateway',
            read: (): Promise<ModelGatewaySeedRead> =>
              readAccountModelGatewaySeed({ paths: [accountFile], decrypt }),
          },
        ],
      });
      const signal = new AbortController().signal;
      const instruction = jest
        .fn<Promise<unknown>, unknown[]>()
        .mockResolvedValue({ outcome: 'seeded' });
      const session = {
        signal,
        lease: { state: 'active' },
        client: { signal, manifest: { has: (): boolean => true }, instruction },
      };
      route.observe(session as unknown as DaemonCredentialSession);
      await route.seedFamily('model-gateway');
      expect(instruction).not.toHaveBeenCalled();
      decrypt = unsealed;
      await route.seedFamily('model-gateway');
      expect(instruction).toHaveBeenCalledTimes(1);
      const [name, params] = instruction.mock.calls[0] as [
        string,
        { family: string; material: string; ifAbsent: boolean },
      ];
      expect(name).toBe('core.vault.family.seed');
      expect(params.family).toBe('model-gateway');
      expect(params.ifAbsent).toBe(true);
      expect(
        parseModelGatewayDocument(params.material)?.records.slot?.apiKey,
      ).toBe('k');
    });
  });

  describe('gateway custody access from main (CAN-10598 G-2b)', () => {
    let client: FakeClient;
    let seedFamily: jest.Mock<Promise<void>, [string]>;
    let admissions: number;
    let route: ModelGatewayCustodyRoute;

    beforeEach(() => {
      resetModelGatewayCustodyAccessForTests();
      client = fakeClient();
      seedFamily = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
      admissions = 0;
      route = {
        client: (): Promise<ModelGatewayCustodyClient> =>
          Promise.resolve(client),
        isLatched: (): boolean => false,
        credentialRoute: { seedFamily },
        admission: (): Promise<boolean> => {
          admissions += 1;
          return Promise.resolve(true);
        },
      };
    });

    afterEach(() => {
      resetModelGatewayCustodyAccessForTests();
      jest.useRealTimers();
    });

    const useReopenTimers = (): void => {
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
      });
    };

    afterAll(() => {
      resetModelGatewayCustodyAccessForTests();
    });

    const status = (
      custody: ModelGatewayCustodyRoute = route,
    ): Promise<unknown> =>
      readModelGatewayCredentialStatusInDaemon(
        { expectedAccountId: ACCOUNT_ID, organizationId: ORGANIZATION_ID },
        custody,
      );

    it('sends nothing without a route to the daemon', async () => {
      await expect(status({ isLatched: () => false })).rejects.toBeInstanceOf(
        ModelGatewayCustodyUnavailableError,
      );
      expect(client.queryMock).not.toHaveBeenCalled();
    });

    it('seeds both families once on notSeeded, then sends again', async () => {
      client.queryMock
        .mockRejectedValueOnce(custodyError(NOT_SEEDED))
        .mockResolvedValueOnce(STATUS);
      await expect(status()).resolves.toEqual(STATUS);
      expect(seedFamily.mock.calls).toEqual([
        [MODEL_GATEWAY_FAMILY_ROW.family],
        [LOCAL_MODEL_GATEWAY_FAMILY_ROW.family],
      ]);
      expect(client.queryMock).toHaveBeenCalledTimes(2);
      const [firstSend, secondSend] = client.queryMock.mock.invocationCallOrder;
      for (const seeded of seedFamily.mock.invocationCallOrder) {
        expect(seeded).toBeGreaterThan(firstSend ?? Infinity);
        expect(seeded).toBeLessThan(secondSend ?? -Infinity);
      }
      expect(client.queryMock.mock.calls[1]?.slice(0, 2)).toEqual(
        client.queryMock.mock.calls[0]?.slice(0, 2),
      );
    });

    it('answers a second notSeeded with the typed repair error, seeding once', async () => {
      client.queryMock.mockRejectedValue(custodyError(NOT_SEEDED));
      const failure = await status().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ModelGatewayCustodyRepairError);
      expect(failure).toMatchObject({
        payload: {
          kind: 'unavailable',
          code: NOT_SEEDED,
          retry: { kind: 'never' },
        },
      });
      expect(seedFamily).toHaveBeenCalledTimes(2);
      expect(client.queryMock).toHaveBeenCalledTimes(2);
    });

    it.each([
      'core.integration.modelGateway.accountChanged',
      'core.integration.modelGatewayCredential.accountChanged',
    ] as const)(
      'waits for admission once on %s, then sends the same request again',
      async (code) => {
        client.queryMock
          .mockRejectedValueOnce(custodyError(code))
          .mockResolvedValueOnce(STATUS);
        await expect(status()).resolves.toEqual(STATUS);
        expect(admissions).toBe(1);
        expect(client.queryMock.mock.calls[1]?.[1]).toEqual({
          expectedAccountId: ACCOUNT_ID,
          organizationId: ORGANIZATION_ID,
        });
        client.queryMock.mockReset();
        client.queryMock.mockRejectedValue(custodyError(code));
        await expect(status()).rejects.toMatchObject({ payload: { code } });
        expect(admissions).toBe(2);
        expect(client.queryMock).toHaveBeenCalledTimes(2);
      },
    );

    it('answers an unreachable daemon with the typed outage error and fixed text', async () => {
      const unreachable: ModelGatewayCustodyRoute = {
        ...route,
        client: (): Promise<ModelGatewayCustodyClient> =>
          Promise.reject(new Error('connect ENOENT /private/tmp/daemon.sock')),
      };
      const failure = await status(unreachable).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ModelGatewayCustodyUnavailableError);
      expect(failure).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(String(failure)).not.toContain('daemon.sock');
      await expect(
        status({ ...route, isLatched: () => true }),
      ).rejects.toBeInstanceOf(ModelGatewayCustodyUnavailableError);
      expect(client.queryMock).not.toHaveBeenCalled();
      expect(seedFamily).not.toHaveBeenCalled();
      expect(admissions).toBe(0);
    });

    it('resends a save lost after dispatch once, under the same idempotency key', async () => {
      client.instructionMock
        .mockRejectedValueOnce(new ModelGatewayCustodyUnavailableError())
        .mockResolvedValueOnce(SAVED);
      const params = {
        organizationId: ORGANIZATION_ID,
        apiKey: 'gw_secret_key',
        baseUrl: URL_ONE,
        expectedAccountId: ACCOUNT_ID,
      };
      await expect(
        saveModelGatewayCredentialInDaemon(params, route),
      ).resolves.toEqual(SAVED);
      expect(client.instructionMock).toHaveBeenCalledTimes(2);
      const keys = client.instructionMock.mock.calls.map(sentKey);
      expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(keys[1]).toBe(keys[0]);
      client.instructionMock.mockReset();
      client.instructionMock.mockRejectedValue(
        new ModelGatewayCustodyUnavailableError(),
      );
      await expect(
        saveModelGatewayCredentialInDaemon(params, route),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', code: CANOPY_OUTCOME_UNKNOWN_CODE },
      });
      expect(client.instructionMock).toHaveBeenCalledTimes(2);
      const next = sentKey(client.instructionMock.mock.calls[0]);
      expect(next).not.toBe(keys[0]);
    });

    it("resends once under the same key when the client reports the save's reply abandoned", async () => {
      const abandoned = new CanopyOperationError({
        kind: 'unavailable',
        message:
          'The response was abandoned; the operation may have completed. Retry with the same idempotency key.',
        retry: { kind: 'same_idempotency_key' },
      });
      client.instructionMock
        .mockRejectedValueOnce(abandoned)
        .mockResolvedValueOnce(SAVED);
      await expect(
        saveModelGatewayCredentialInDaemon(
          {
            organizationId: ORGANIZATION_ID,
            apiKey: 'gw_secret_key',
            baseUrl: URL_ONE,
          },
          route,
        ),
      ).resolves.toEqual(SAVED);
      const keys = client.instructionMock.mock.calls.map(sentKey);
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
    });

    it('never resends a typed save refusal, a save never sent, or a lost unkeyed write', async () => {
      const policy = new CanopyOperationError({
        kind: 'permission_denied',
        code: 'core.integration.modelGatewayCredential.outsideAccountPolicy',
        message: 'AI gateway authorization is unavailable',
        retry: { kind: 'never' },
      });
      client.instructionMock.mockRejectedValueOnce(policy);
      await expect(
        saveModelGatewayCredentialInDaemon(
          {
            organizationId: ORGANIZATION_ID,
            apiKey: 'gw_secret_key',
            baseUrl: URL_ONE,
          },
          route,
        ),
      ).rejects.toBe(policy);
      expect(client.instructionMock).toHaveBeenCalledTimes(1);
      client.instructionMock.mockReset();
      await expect(
        saveModelGatewayCredentialInDaemon(
          {
            organizationId: ORGANIZATION_ID,
            apiKey: 'gw_secret_key',
            baseUrl: URL_ONE,
          },
          { ...route, isLatched: () => true },
        ),
      ).rejects.toBeInstanceOf(ModelGatewayCustodyUnavailableError);
      expect(client.instructionMock).not.toHaveBeenCalled();
      client.instructionMock.mockRejectedValue(
        new ModelGatewayCustodyUnavailableError(),
      );
      await expect(
        clearModelGatewayCredentialInDaemon(
          {
            scope: 'gateway',
            expectedAccountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
          },
          route,
        ),
      ).rejects.toBeInstanceOf(ModelGatewayCustodyUnavailableError);
      expect(client.instructionMock).toHaveBeenCalledTimes(1);
    });

    it('caches the device gateway while the events are open, and fans every change out', async () => {
      useReopenTimers();
      const device = {
        organizationId: DEVICE_ORGANIZATION_ID,
        gateway: null,
        gatewayKind: null,
        revision: 'absent',
        endpointHosts: [],
      };
      client.queryMock.mockResolvedValue(device);
      const heard: ModelGatewayCustodyEvent[] = [];
      subscribeModelGatewayCustodyChanges((change) => {
        heard.push(change);
      }, route);
      subscribeModelGatewayCustodyChanges(() => {
        throw new Error('A broken listener');
      }, route);
      await settle();
      await expect(readModelGatewayDeviceInDaemon({}, route)).resolves.toEqual(
        device,
      );
      await readModelGatewayDeviceInDaemon({}, route);
      expect(client.openStreamMock).toHaveBeenCalledTimes(1);
      expect(client.queryMock).toHaveBeenCalledTimes(1);
      client.emit({ kind: 'item', item: { family: 'model-gateway' } });
      await readModelGatewayDeviceInDaemon({}, route);
      expect(client.queryMock).toHaveBeenCalledTimes(1);
      client.emit({ kind: 'item', item: { family: 'local-model-gateway' } });
      await readModelGatewayDeviceInDaemon({}, route);
      expect(client.queryMock).toHaveBeenCalledTimes(2);
      client.instructionMock.mockResolvedValueOnce({ cleared: true });
      await clearModelGatewayCredentialInDaemon(
        {
          scope: 'gateway',
          expectedAccountId: ACCOUNT_ID,
          organizationId: ORGANIZATION_ID,
        },
        route,
      );
      await readModelGatewayDeviceInDaemon({}, route);
      expect(client.queryMock).toHaveBeenCalledTimes(3);
      client.emit({ kind: 'end', error: null });
      await readModelGatewayDeviceInDaemon({}, route);
      expect(client.queryMock).toHaveBeenCalledTimes(4);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1_999);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(2);
      await readModelGatewayDeviceInDaemon({}, route);
      await readModelGatewayDeviceInDaemon({}, route);
      expect(client.queryMock).toHaveBeenCalledTimes(5);
      expect(heard).toEqual([
        { family: null },
        { family: 'model-gateway' },
        { family: 'local-model-gateway' },
        { family: null },
        { family: null },
      ]);
    });

    it('detaches from a stream that ends while it subscribes, and caches nothing', async () => {
      useReopenTimers();
      const unsubscribed = jest.fn();
      const close = jest.fn();
      client.openStreamMock.mockResolvedValueOnce({
        onFrame: (listener: (frame: unknown) => void): (() => void) => {
          listener({ kind: 'item', item: { family: 'model-gateway' } });
          listener({ kind: 'end', error: null });
          listener({ kind: 'item', item: { family: 'local-model-gateway' } });
          return unsubscribed;
        },
        close,
      });
      const heard: ModelGatewayCustodyEvent[] = [];
      subscribeModelGatewayCustodyChanges((change) => {
        heard.push(change);
      }, route);
      await settle();
      expect(heard).toEqual([
        { family: null },
        { family: 'model-gateway' },
        { family: null },
      ]);
      expect(unsubscribed).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      client.queryMock.mockResolvedValue({
        organizationId: DEVICE_ORGANIZATION_ID,
        gateway: null,
        gatewayKind: null,
        revision: 'absent',
        endpointHosts: [],
      });
      await readModelGatewayDeviceInDaemon({}, route);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(2_000);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(2);
      await readModelGatewayDeviceInDaemon({}, route);
      await readModelGatewayDeviceInDaemon({}, route);
      expect(client.queryMock).toHaveBeenCalledTimes(2);
    });

    it('reopens a failing stream only on its backoff, however often listeners re-read', async () => {
      useReopenTimers();
      client.openStreamMock.mockRejectedValue(
        new ModelGatewayCustodyUnavailableError(),
      );
      client.queryMock.mockResolvedValue({
        organizationId: DEVICE_ORGANIZATION_ID,
        gateway: null,
        gatewayKind: null,
        revision: 'absent',
        endpointHosts: [],
      });
      const rereads = (): Promise<void> =>
        Promise.all(
          Array.from({ length: 3 }, () =>
            readModelGatewayDeviceInDaemon({}, route),
          ),
        ).then(settle);
      subscribeModelGatewayCustodyChanges(() => undefined, route);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(1);
      await rereads();
      jest.advanceTimersByTime(1_999);
      await rereads();
      expect(client.openStreamMock).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(2);
      await rereads();
      jest.advanceTimersByTime(4_999);
      await rereads();
      expect(client.openStreamMock).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(1);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(3);
      expect(client.queryMock).toHaveBeenCalledTimes(12);
    });

    it("waits for the reopen's backoff when a listener re-reads on the stream's end", async () => {
      useReopenTimers();
      client.queryMock.mockResolvedValue({
        organizationId: DEVICE_ORGANIZATION_ID,
        gateway: null,
        gatewayKind: null,
        revision: 'absent',
        endpointHosts: [],
      });
      const rereads: Promise<unknown>[] = [];
      subscribeModelGatewayCustodyChanges(() => {
        rereads.push(readModelGatewayDeviceInDaemon({}, route));
      }, route);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(1);
      client.emit({ kind: 'end', error: null });
      await Promise.all(rereads);
      await settle();
      expect(rereads).toHaveLength(2);
      expect(client.openStreamMock).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(2_000);
      await settle();
      expect(client.openStreamMock).toHaveBeenCalledTimes(2);
    });

    it('keeps backing off a stream the daemon ends at once, and resets after a stable one', async () => {
      useReopenTimers();
      subscribeModelGatewayCustodyChanges(() => undefined, route);
      await settle();
      const endThenReopenAfter = async (delay: number): Promise<void> => {
        const opens = client.openStreamMock.mock.calls.length;
        client.emit({ kind: 'end', error: null });
        jest.advanceTimersByTime(delay - 1);
        await settle();
        expect(client.openStreamMock).toHaveBeenCalledTimes(opens);
        jest.advanceTimersByTime(1);
        await settle();
        expect(client.openStreamMock).toHaveBeenCalledTimes(opens + 1);
      };
      await endThenReopenAfter(2_000);
      await endThenReopenAfter(5_000);
      await endThenReopenAfter(15_000);
      jest.advanceTimersByTime(30_000);
      await endThenReopenAfter(2_000);
    });
  });

  describe("gateway custody seeds through main's family seed table (CAN-10598 G-2b)", () => {
    it('seeds both families unsealed on notSeeded, then sends again', async () => {
      const sent: { name: string; params: Record<string, unknown> }[] = [];
      const seeds = {
        'model-gateway': { material: 'account-document', generation: 'g-a' },
        'local-model-gateway': {
          material: 'device-document',
          generation: 'g-d',
        },
      };
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../lib/model-gateway-seed', () => ({
          ...jest.requireActual<typeof ModelGatewaySeedModule>(
            '../lib/model-gateway-seed',
          ),
          readAccountModelGatewaySeed: (): Promise<ModelGatewaySeedRead> =>
            Promise.resolve({ kind: 'seed', ...seeds['model-gateway'] }),
          readDeviceModelGatewaySeed: (): Promise<ModelGatewaySeedRead> =>
            Promise.resolve({ kind: 'seed', ...seeds['local-model-gateway'] }),
        }));
        const { daemonCredentialRoute: credentials } = jest.requireActual<
          typeof DaemonCredentialRouteModule
        >('../canopy-runtime/daemon-credential-route');
        const access = jest.requireActual<typeof CustodyAccessModule>(
          '../canopy-runtime/electron-daemon-model-gateway-custody-access',
        );
        const signal = new AbortController().signal;
        const lease = { state: 'pending' };
        credentials.observe({
          signal,
          lease,
          client: {
            signal,
            manifest: { has: (): boolean => true },
            instruction: (
              name: string,
              params: Record<string, unknown>,
            ): Promise<unknown> => {
              sent.push({ name, params });
              return Promise.resolve({ outcome: 'seeded' });
            },
          },
        } as unknown as DaemonCredentialSession);
        await credentials.seed();
        lease.state = 'active';
        const { CanopyOperationError: IsolatedError } = jest.requireActual<
          typeof CoreRuntimeModule
        >('@canopy/core-runtime');
        const client = fakeClient();
        client.queryMock
          .mockRejectedValueOnce(
            new IsolatedError({
              kind: 'unavailable',
              code: NOT_SEEDED,
              message: 'The AI gateway keys have not been moved yet.',
              retry: { kind: 'same_request' },
            }),
          )
          .mockResolvedValueOnce(STATUS);
        try {
          await expect(
            access.readModelGatewayCredentialStatusInDaemon(
              {
                expectedAccountId: ACCOUNT_ID,
                organizationId: ORGANIZATION_ID,
              },
              {
                client: (): Promise<ModelGatewayCustodyClient> =>
                  Promise.resolve(client),
                isLatched: (): boolean => false,
                admission: (): Promise<boolean> => Promise.resolve(true),
              },
            ),
          ).resolves.toEqual(STATUS);
        } finally {
          access.resetModelGatewayCustodyAccessForTests();
        }
        expect(client.queryMock).toHaveBeenCalledTimes(2);
      });
      jest.dontMock('../lib/model-gateway-seed');
      expect(sent).toEqual([
        {
          name: 'core.vault.family.seed',
          params: {
            family: MODEL_GATEWAY_FAMILY_ROW.family,
            ...seeds['model-gateway'],
            ifAbsent: true,
          },
        },
        {
          name: 'core.vault.family.seed',
          params: {
            family: LOCAL_MODEL_GATEWAY_FAMILY_ROW.family,
            ...seeds['local-model-gateway'],
            ifAbsent: true,
          },
        },
      ]);
    });
  });
}
