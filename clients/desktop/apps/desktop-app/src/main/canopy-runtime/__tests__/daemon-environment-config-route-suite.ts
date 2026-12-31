import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { markCanopyAnswer } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  createEnvironmentConfigFileStore,
  ENVIRONMENT_CONFIG_FILE_NAME,
} from '@canopy/core-runtime/node/user-environment';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES,
  CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION,
  type ConfigEnvironmentSaveParams,
  type ConfigEnvironmentSaveResult,
} from '@canopy/protocol/canopy-core';
import {
  electronDaemonRefusal,
  type ElectronDaemonSession,
} from '../electron-daemon-connection';
import { INTERFACE_RELAY_ALLOWLIST } from '../renderer-relay/interface-allowlist.generated';
import {
  createDaemonEnvironmentConfigSaveRoute,
  DAEMON_ENVIRONMENT_CONFIG_SAVE_PLATFORMS,
  environmentConfigSaveSender,
  type DaemonEnvironmentConfigSaveClient,
} from '../daemon-environment-config-route';

function sampleSaveParams(
  overrides: {
    readonly name?: string;
    readonly encryptedVariables?: string;
    readonly createdAt?: string;
    readonly updatedAt?: string;
  } = {},
): ConfigEnvironmentSaveParams {
  return {
    file: {
      version: 2,
      data: {
        environments: [
          {
            id: 'overall',
            name: overrides.name ?? 'Overall',
            parentId: null,
            isDefault: true,
            defaultKind: 'overall',
            uiMode: 'key-value',
            encryptedVariables:
              overrides.encryptedVariables ??
              Buffer.from('cipher', 'utf8').toString('base64'),
            createdAt: overrides.createdAt ?? '2026-12-18T00:00:00.000Z',
            updatedAt: overrides.updatedAt ?? '2026-12-18T00:00:00.000Z',
          },
        ],
        globalRuntimes: {
          canopy: 'overall',
          agent: 'overall',
          pipeline: 'overall',
        },
        workspaceAssignments: [],
      },
    },
    expectedGeneration: null,
  };
}

type FakeSessionGetter = jest.Mock<
  Promise<ElectronDaemonSession<DaemonEnvironmentConfigSaveClient>>,
  [unknown, AbortSignal, unknown?]
>;

type FakeInstructionFn = jest.Mock<
  Promise<ConfigEnvironmentSaveResult>,
  [
    string,
    ConfigEnvironmentSaveParams,
    {
      readonly metadata?: { readonly deadlineAt?: string };
      readonly signal?: AbortSignal;
    }?,
  ]
>;

function makeFakeSession(
  overrides: {
    readonly offers?: boolean;
    readonly aborted?: boolean;
    readonly instruction?: FakeInstructionFn;
    readonly leaseId?: string;
  } = {},
): {
  readonly session: ElectronDaemonSession<DaemonEnvironmentConfigSaveClient>;
  readonly client: DaemonEnvironmentConfigSaveClient;
  readonly instruction: FakeInstructionFn;
  readonly close: jest.Mock<Promise<void>, []>;
  readonly controller: AbortController;
} {
  const controller = new AbortController();
  if (overrides.aborted) controller.abort();
  const instruction: FakeInstructionFn =
    overrides.instruction ??
    jest.fn().mockResolvedValue({ generation: 'a'.repeat(64) });
  const close = jest.fn<Promise<void>, []>(() => {
    controller.abort();
    return Promise.resolve();
  });
  const offeredOps: ReadonlySet<string> = new Set(
    (overrides.offers ?? true) ? [CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION] : [],
  );
  const emptySet: ReadonlySet<string> = new Set();
  const client: DaemonEnvironmentConfigSaveClient = {
    instruction:
      instruction as unknown as DaemonEnvironmentConfigSaveClient['instruction'],
    close,
    manifest: {
      operations: offeredOps,
      events: emptySet,
      streams: emptySet,
      has: (kind, name) => kind === 'operations' && offeredOps.has(name),
    },
    signal: controller.signal,
    identity: {
      connectionId: 'conn-test',
      authorityId: 'auth-test',
      runtimeId: 'runtime-test',
      hostId: 'host-test',
      daemonEpoch: 'epoch-test',
      profile: 'core+worker',
      buildVersion: 'test',
      protocolVersion: 1,
    },
  };
  const session: ElectronDaemonSession<DaemonEnvironmentConfigSaveClient> = {
    client,
    signal: controller.signal,
    close,
    lease: {
      state: 'active',
      lease: {
        leaseId: overrides.leaseId ?? 'lease-1',
        clientInstanceId: 'electron-main:config-updates',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        renewAfterMs: 5_000,
        revision: 1,
      },
      register: (): (() => void) => (): void => undefined,
    },
  };
  return { session, client, instruction, close, controller };
}

function makeSenderRoute(options: {
  readonly platform?: 'darwin' | 'linux' | 'win32' | null;
  readonly reachable?: () => boolean;
  readonly getSession: FakeSessionGetter;
  readonly adoptOwner?: jest.Mock<Promise<void>, []>;
  readonly rpcTimeoutMs?: number;
  readonly handoverBoundMs?: number;
  readonly idle?: jest.Mock<Promise<boolean>, [object, AbortSignal]>;
}): ReturnType<typeof createDaemonEnvironmentConfigSaveRoute> {
  const send = environmentConfigSaveSender<DaemonEnvironmentConfigSaveClient>({
    selected: () => true,
    connections: () => ({
      get: options.getSession,
      ...(options.idle ? { idle: options.idle } : {}),
    }),
    filesContext: () =>
      Promise.resolve({
        authorityId: 'auth-test',
        canonicalDataRoot: '/tmp/canopy-test-data',
      }),
    sameDataRoot: () => Promise.resolve(true),
    health: {
      isLatched: () => options.reachable?.() === false,
      enableConsumer: () => undefined,
      noteFallback: () => undefined,
    },
    onLeaseActive: () => (): void => undefined,
    adoptOwner: options.adoptOwner ?? ((): Promise<void> => Promise.resolve()),
    isAnotherBuild: () => false,
    ...(options.rpcTimeoutMs !== undefined
      ? { rpcTimeoutMs: options.rpcTimeoutMs }
      : {}),
    ...(options.handoverBoundMs !== undefined
      ? { handoverBoundMs: options.handoverBoundMs }
      : {}),
  });
  return createDaemonEnvironmentConfigSaveRoute({
    platform: options.platform === undefined ? 'darwin' : options.platform,
    ...(options.reachable ? { reachable: options.reachable } : {}),
    send,
  });
}

export function registerDaemonEnvironmentConfigRouteGolden(): void {
  describe('daemon environment config save route (CAN-9905)', () => {
    const tempRoots: string[] = [];

    afterEach(async () => {
      await Promise.all(
        tempRoots
          .splice(0)
          .map((dir) => rm(dir, { recursive: true, force: true })),
      );
    });

    it('selects darwin, linux, and win32 by default and stays excluded from the renderer relay allowlist', () => {
      expect(DAEMON_ENVIRONMENT_CONFIG_SAVE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST)) {
        expect(mode.instruction).not.toContain(
          CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION,
        );
      }
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'routes core.config.environment.save on %s with a bounded deadline and returns the committed generation',
      async (platform) => {
        const expectedGen = 'b'.repeat(64);
        const fake = makeFakeSession({
          instruction: jest.fn().mockResolvedValue({ generation: expectedGen }),
        });
        const save = makeSenderRoute({
          platform,
          getSession: jest.fn().mockResolvedValue(fake.session),
        });
        const params = sampleSaveParams({
          name: 'Long '.repeat(60),
          createdAt: '',
          updatedAt: '',
        });
        await expect(save(params)).resolves.toEqual({
          generation: expectedGen,
        });
        expect(fake.instruction).toHaveBeenCalledTimes(1);
        const [calledOp, calledParams, calledOptions] =
          fake.instruction.mock.calls[0] ?? [];
        expect(calledOp).toBe(CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION);
        expect(calledParams).toEqual(params);
        expect(typeof calledOptions?.metadata?.deadlineAt).toBe('string');
        expect(calledOptions?.signal).toBeInstanceOf(AbortSignal);
      },
    );

    it('validates size and canonical base64 before dispatch instead of reporting an unknown save outcome', async () => {
      const getSession = jest.fn();
      const save = makeSenderRoute({ getSession });

      // Oversized payload fails pre-send with documented tooLarge code.
      const huge = sampleSaveParams({
        encryptedVariables: 'A'.repeat(
          CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES + 4,
        ),
      });
      await expect(save(huge)).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.config.environment.tooLarge',
          details: { effects: 'none' },
        },
      });
      expect(getSession).not.toHaveBeenCalled();

      // Malformed Base64 and non-canonical padding bits fail pre-send with definite invalid_argument.
      for (const invalidBase64 of ['not-b64!', 'YR==', 'AB==']) {
        const badBase64 = sampleSaveParams({
          encryptedVariables: invalidBase64,
        });
        await expect(save(badBase64)).rejects.toMatchObject({
          payload: {
            kind: 'invalid_argument',
            details: { effects: 'none' },
          },
        });
      }
      expect(getSession).not.toHaveBeenCalled();
    });

    it('recovers via bounded owner handover and reprobes once when a surviving daemon initially omits the operation', async () => {
      const expectedGen = 'c'.repeat(64);
      const stale = makeFakeSession({ offers: false, leaseId: 'lease-stale' });
      const adopted = makeFakeSession({
        offers: true,
        leaseId: 'lease-adopted',
        instruction: jest.fn().mockResolvedValue({ generation: expectedGen }),
      });
      const adoptOwner = jest
        .fn<Promise<void>, []>()
        .mockResolvedValue(undefined);
      const getSession: FakeSessionGetter = jest
        .fn()
        .mockResolvedValueOnce(stale.session)
        .mockResolvedValueOnce(adopted.session);

      const save = makeSenderRoute({
        platform: 'darwin',
        getSession,
        adoptOwner,
      });

      const params = sampleSaveParams();
      await expect(save(params)).resolves.toEqual({ generation: expectedGen });

      expect(adoptOwner).toHaveBeenCalledTimes(1);
      expect(stale.close).toHaveBeenCalledTimes(1);
      expect(stale.instruction).not.toHaveBeenCalled();
      expect(getSession).toHaveBeenCalledTimes(2);
      expect(getSession.mock.calls[1]?.[2]).toMatchObject({
        reprobe: true,
        replacing: [stale.session],
      });
      // Write sent strictly once on the adopted session.
      expect(adopted.instruction).toHaveBeenCalledTimes(1);
    });

    it('bounds a stalled daemon reply, preserves the shared lease on timeout/cancel, and allows subsequent saves', async () => {
      let callIndex = 0;
      const expectedGen = 'd'.repeat(64);
      const instructionMock: FakeInstructionFn = jest.fn(
        (
          _op: string,
          _params: ConfigEnvironmentSaveParams,
          opts?: {
            readonly metadata?: { readonly deadlineAt?: string };
            readonly signal?: AbortSignal;
          },
        ) => {
          callIndex += 1;
          if (callIndex === 1) {
            // Stalled daemon: never replies until aborted or ignored.
            return new Promise<ConfigEnvironmentSaveResult>(() => undefined);
          }
          if (callIndex === 2) {
            return new Promise<ConfigEnvironmentSaveResult>(
              (_resolve, reject) => {
                opts?.signal?.addEventListener('abort', () => {
                  reject(
                    new CanopyClientError({
                      kind: 'cancelled',
                      message: 'aborted by caller',
                      retry: { kind: 'never' },
                    }),
                  );
                });
              },
            );
          }
          return Promise.resolve({ generation: expectedGen });
        },
      );
      const fake = makeFakeSession({
        instruction: instructionMock,
      });

      const save = makeSenderRoute({
        platform: 'linux',
        getSession: jest.fn().mockResolvedValue(fake.session),
        rpcTimeoutMs: 40,
      });

      // 1. Stalled daemon times out and reports effects: 'unknown' without closing the session.
      await expect(save(sampleSaveParams())).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'unknown' },
        },
      });
      expect(fake.close).not.toHaveBeenCalled();
      expect(fake.controller.signal.aborted).toBe(false);

      // 2. Caller abort after dispatch reports effects: 'unknown' and preserves the shared session.
      const callerAbort = new AbortController();
      const pending = save(sampleSaveParams(), callerAbort.signal);
      setTimeout(() => callerAbort.abort(), 5);
      await expect(pending).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'unknown' },
        },
      });
      expect(fake.close).not.toHaveBeenCalled();
      expect(fake.controller.signal.aborted).toBe(false);

      // 3. Subsequent save succeeds immediately on the same intact session.
      await expect(save(sampleSaveParams())).resolves.toEqual({
        generation: expectedGen,
      });
    });

    it('fails closed with zero fallback when unsupported, latched, unreachable, unadvertised after adoption, or dropped mid-flight', async () => {
      const params = sampleSaveParams();

      const unsupported = makeSenderRoute({
        platform: null,
        getSession: jest.fn(),
      });
      await expect(unsupported(params)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'none', reason: 'unsupported_platform' },
        },
      });

      const latchedSession = jest.fn();
      const latched = makeSenderRoute({
        platform: 'win32',
        reachable: () => false,
        getSession: latchedSession,
      });
      await expect(latched(params)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'none', reason: 'latched' },
        },
      });
      expect(latchedSession).not.toHaveBeenCalled();

      const unreachable = makeSenderRoute({
        platform: 'darwin',
        getSession: jest.fn().mockRejectedValue(new Error('connect ENOENT')),
      });
      await expect(unreachable(params)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'none' },
        },
      });

      const stale = makeFakeSession({ offers: false });
      const stillMissing = makeFakeSession({ offers: false });
      const unadvertised = makeSenderRoute({
        platform: 'linux',
        getSession: jest
          .fn()
          .mockResolvedValueOnce(stale.session)
          .mockResolvedValueOnce(stillMissing.session),
      });
      await expect(unadvertised(params)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'none', reason: 'unsupported_operation' },
        },
      });
      expect(stale.instruction).not.toHaveBeenCalled();
      expect(stillMissing.instruction).not.toHaveBeenCalled();

      // Post-dispatch daemon deadline_exceeded reply and lease-expired reply
      // can arrive after rename completed: both surface effects: 'unknown'.
      const deadlineReply = makeFakeSession({
        instruction: jest.fn().mockRejectedValue(
          markCanopyAnswer(
            new CanopyClientError({
              kind: 'deadline_exceeded',
              message: 'deadline elapsed',
              retry: { kind: 'same_request' },
            }),
          ),
        ),
      });
      await expect(
        makeSenderRoute({
          platform: 'darwin',
          getSession: jest.fn().mockResolvedValue(deadlineReply.session),
        })(params),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'unknown' },
        },
      });

      const leaseExpiredReply = makeFakeSession({
        instruction: jest.fn().mockRejectedValue(
          markCanopyAnswer(
            new CanopyClientError({
              kind: 'not_found',
              message: 'The client lease expired.',
              retry: { kind: 'same_request' },
            }),
          ),
        ),
      });
      await expect(
        makeSenderRoute({
          platform: 'darwin',
          getSession: jest.fn().mockResolvedValue(leaseExpiredReply.session),
        })(params),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'unknown' },
        },
      });

      const leaseMovedReply = makeFakeSession({
        instruction: jest.fn().mockRejectedValue(
          markCanopyAnswer(
            new CanopyClientError({
              kind: 'failed_precondition',
              message: 'The client lease moved to another connection.',
              retry: { kind: 'same_request' },
            }),
          ),
        ),
      });
      await expect(
        makeSenderRoute({
          platform: 'darwin',
          getSession: jest.fn().mockResolvedValue(leaseMovedReply.session),
        })(params),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'unknown' },
        },
      });

      // Dispatcher unknown-outcome reply (unavailable with retry: never and no
      // details.effects, e.g. deadline elapsed after rename) maps to
      // effects: 'unknown' so Electron reconciles disk and refreshes runtimes.
      const dispatcherUnknownReply = makeFakeSession({
        instruction: jest.fn().mockRejectedValue(
          markCanopyAnswer(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'The outcome is unknown.',
              retry: { kind: 'never' },
            }),
          ),
        ),
      });
      await expect(
        makeSenderRoute({
          platform: 'darwin',
          getSession: jest
            .fn()
            .mockResolvedValue(dispatcherUnknownReply.session),
        })(params),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'unknown' },
        },
      });

      // Pre-admission lease-required refusal guarantees nothing was written.
      const leaseRequiredReply = makeFakeSession({
        instruction: jest.fn().mockRejectedValue(
          markCanopyAnswer(
            new CanopyClientError({
              kind: 'not_found',
              message:
                'This operation requires a live client lease on this connection.',
              retry: { kind: 'same_request' },
            }),
          ),
        ),
      });
      await expect(
        makeSenderRoute({
          platform: 'darwin',
          getSession: jest.fn().mockResolvedValue(leaseRequiredReply.session),
        })(params),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'none', reason: 'lease_unavailable' },
        },
      });

      // A post-forward recovery-hold refusal (tagged with electronDaemonRefusal
      // without the pre-forward marker) must surface effects: 'unknown' so main
      // reconciles disk instead of assuming nothing was written.
      const postForwardHold = makeFakeSession({
        instruction: jest.fn().mockRejectedValue(electronDaemonRefusal()),
      });
      await expect(
        makeSenderRoute({
          platform: 'darwin',
          getSession: jest.fn().mockResolvedValue(postForwardHold.session),
        })(params),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'unknown' },
        },
      });

      // Connection drop after send surfaces outcome unknown (`effects: 'unknown'`).
      const dropped = makeFakeSession({
        instruction: jest.fn().mockRejectedValue(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'transport closed',
            retry: { kind: 'same_request' },
          }),
        ),
      });
      const routeDropped = makeSenderRoute({
        platform: 'darwin',
        getSession: jest.fn().mockResolvedValue(dropped.session),
      });
      await expect(routeDropped(params)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.config.environment.unavailable',
          details: { effects: 'unknown' },
        },
      });
    });

    it('propagates typed daemon conflict and tooLarge answers verbatim', async () => {
      const conflictError = markCanopyAnswer(
        new CanopyClientError({
          kind: 'conflict',
          code: 'core.config.environment.conflict',
          message: 'changed on disk',
          retry: { kind: 'never' },
        }),
      );
      const conflictSession = makeFakeSession({
        instruction: jest.fn().mockRejectedValue(conflictError),
      });
      const route = makeSenderRoute({
        platform: 'darwin',
        getSession: jest.fn().mockResolvedValue(conflictSession.session),
      });
      await expect(route(sampleSaveParams())).rejects.toMatchObject({
        payload: {
          kind: 'conflict',
          code: 'core.config.environment.conflict',
        },
      });

      const tooLargeError = markCanopyAnswer(
        new CanopyClientError({
          kind: 'invalid_argument',
          code: 'core.config.environment.tooLarge',
          message: 'too large',
          retry: { kind: 'never' },
        }),
      );
      const tooLargeSession = makeFakeSession({
        instruction: jest.fn().mockRejectedValue(tooLargeError),
      });
      const tooLargeRoute = makeSenderRoute({
        platform: 'win32',
        getSession: jest.fn().mockResolvedValue(tooLargeSession.session),
      });
      await expect(tooLargeRoute(sampleSaveParams())).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.config.environment.tooLarge',
        },
      });
    });

    it('migrates legacy data and v1 configs through the daemon, resolves kept secrets, and avoids returning defaults on concurrent migration reads', async () => {
      const root = await mkdtemp(join(tmpdir(), 'canopy-env-store-golden-'));
      tempRoots.push(root);
      const dataDir = join(root, 'data');
      const secureDir = join(root, 'secure');
      await mkdir(dataDir, { recursive: true });
      await mkdir(secureDir, { recursive: true });

      const secureFilePath = join(secureDir, ENVIRONMENT_CONFIG_FILE_NAME);
      const legacyDataFilePath = join(dataDir, ENVIRONMENT_CONFIG_FILE_NAME);
      const legacyV1FilePath = join(secureDir, 'user-environment.json');

      const daemonStore = createEnvironmentConfigFileStore({
        filePath: secureFilePath,
        legacyDataFilePath,
        platform: { flushDirectory: () => Promise.resolve() },
      });
      const saveCalls: ConfigEnvironmentSaveParams[] = [];
      let failAfterCommitOnce = false;
      let deferredCommitParams: ConfigEnvironmentSaveParams | null = null;
      const seedFamily = jest.fn().mockResolvedValue(undefined);
      const reconciledRefresh = jest.fn().mockResolvedValue(undefined);

      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../lib/linux-secret-service', () => ({
          getLinuxSecretServiceState: (): string => 'secure',
          getLinuxSecretServiceStateAsync: (): Promise<string> =>
            Promise.resolve('secure'),
        }));
        jest.doMock('electron', () => ({
          app: {
            isReady: (): boolean => true,
          },
          safeStorage: {
            isEncryptionAvailable: (): boolean => true,
            getSelectedStorageBackend: (): string =>
              process.platform === 'linux' ? 'gnome_libsecret' : 'keychain',
            encryptString: (text: string): Buffer =>
              Buffer.from(`enc:${text}`, 'utf8'),
            decryptString: (buf: Buffer): string => {
              const decoded = buf.toString('utf8');
              if (!decoded.startsWith('enc:')) {
                throw new Error('corrupt cipher');
              }
              return decoded.slice(4);
            },
          },
        }));
        jest.doMock('@canopy/execution-engine/canopy-paths', () => ({
          getEnvironmentConfigFilePath: (): string => secureFilePath,
          getLegacyEnvironmentConfigFilePath: (): string => legacyDataFilePath,
          getInternalLegacySharedEnvironmentConfigFilePath: (): string | null =>
            null,
          getUserEnvironmentFilePath: (): string => legacyV1FilePath,
        }));
        jest.doMock('../daemon-environment-config-route', () => ({
          saveEnvironmentConfigInDaemon: async (
            params: ConfigEnvironmentSaveParams,
          ): Promise<ConfigEnvironmentSaveResult> => {
            saveCalls.push(params);
            if (deferredCommitParams !== null) {
              deferredCommitParams = params;
              throw new CanopyOperationError({
                kind: 'unavailable',
                code: 'core.config.environment.unavailable',
                message: 'timed out while install still pending',
                details: { effects: 'unknown' },
                retry: { kind: 'same_request' },
              });
            }
            const committed = await daemonStore.save(params);
            if (failAfterCommitOnce) {
              failAfterCommitOnce = false;
              throw new CanopyOperationError({
                kind: 'unavailable',
                code: 'core.config.environment.unavailable',
                message: 'reply lost after commit',
                details: { effects: 'unknown' },
                retry: { kind: 'same_request' },
              });
            }
            return committed;
          },
        }));
        jest.doMock('../daemon-credential-route', () => ({
          daemonCredentialRoute: { seedFamily },
        }));

        const store = await import('../../lib/user-environment-store');
        const runtime = await import('../../lib/user-environment-runtime');

        // 1. Legacy `<data>/environments.json` migrated via daemon + overlapping
        //    concurrent read must both see the migrated config (never defaults).
        const legacyEnvFile = {
          version: 2,
          data: {
            environments: [
              {
                id: 'overall',
                name: 'Overall',
                parentId: null,
                isDefault: true,
                defaultKind: 'overall',
                uiMode: 'key-value',
                encryptedVariables: Buffer.from(
                  `enc:${JSON.stringify([{ key: 'API_KEY', value: 'shh-secret', secret: true }])}`,
                  'utf8',
                ).toString('base64'),
                createdAt: '2026-12-18T00:00:00.000Z',
                updatedAt: '2026-12-18T00:00:00.000Z',
              },
              {
                id: 'staging',
                name: 'Migrated Legacy',
                parentId: 'overall',
                isDefault: false,
                uiMode: 'key-value',
                encryptedVariables: Buffer.from(
                  `enc:${JSON.stringify([{ key: 'STAGE', value: 'prod' }])}`,
                  'utf8',
                ).toString('base64'),
                createdAt: '2026-12-18T00:00:00.000Z',
                updatedAt: '2026-12-18T00:00:00.000Z',
              },
            ],
            globalRuntimes: {
              canopy: 'overall',
              agent: 'overall',
              pipeline: 'overall',
            },
            workspaceAssignments: [],
          },
        };
        await writeFile(
          legacyDataFilePath,
          JSON.stringify(legacyEnvFile, null, 2),
          'utf8',
        );

        const [readA, readB] = await Promise.all([
          store.readEnvironmentConfig(),
          store.readEnvironmentConfig(),
        ]);
        expect(
          readA.data.environments.find((env) => env.id === 'staging')?.name,
        ).toBe('Migrated Legacy');
        expect(
          readB.data.environments.find((env) => env.id === 'staging')?.name,
        ).toBe('Migrated Legacy');
        expect(
          readA.data.environments.find((env) => env.id === 'overall')
            ?.variables,
        ).toEqual([{ key: 'API_KEY', value: 'shh-secret', secret: true }]);
        expect(
          readB.data.environments.find((env) => env.id === 'overall')
            ?.variables,
        ).toEqual([{ key: 'API_KEY', value: 'shh-secret', secret: true }]);
        await expect(lstat(legacyDataFilePath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(saveCalls[0]?.removeLegacyDataFile).toBe(true);
        expect(seedFamily).toHaveBeenCalledWith('user-environment-secrets');

        // 2. Kept stored-secret resolution in `writeEnvironmentConfig` preserves
        //    the secret value on disk and sends exact-bytes `expectedGeneration`.
        const view = await store.readEnvironmentConfigView();
        const savedView = await store.writeEnvironmentConfig({
          ...view.data,
          environments: view.data.environments.map((env) =>
            env.id === 'staging' ? { ...env, name: 'Updated Name' } : env,
          ),
        });
        expect(savedView.ok).toBe(true);
        expect(
          savedView.data.environments.find((env) => env.id === 'staging')?.name,
        ).toBe('Updated Name');
        const reloaded = await store.readEnvironmentConfig();
        expect(
          reloaded.data.environments.find((env) => env.id === 'overall')
            ?.variables,
        ).toEqual([{ key: 'API_KEY', value: 'shh-secret', secret: true }]);
        const lastSave = saveCalls[saveCalls.length - 1];
        expect(lastSave?.expectedGeneration).toMatch(/^[0-9a-f]{64}$/);

        // 2b. When a save commits on disk but the reply is lost (effects:
        //     'unknown'), Electron reconciles from disk, reseeds the vault
        //     mirror, and notifies active-runtime refresh observers without
        //     replaying the write.
        const stopObserver =
          store.onEnvironmentConfigReconciledCommit(reconciledRefresh);
        try {
          seedFamily.mockClear();
          reconciledRefresh.mockClear();
          const saveCallsBeforeLostReply = saveCalls.length;
          failAfterCommitOnce = true;
          const viewBeforeLost = await store.readEnvironmentConfigView();
          await expect(
            store.writeEnvironmentConfig({
              ...viewBeforeLost.data,
              environments: viewBeforeLost.data.environments.map((env) =>
                env.id === 'staging'
                  ? { ...env, name: 'Committed On Lost' }
                  : env,
              ),
            }),
          ).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              code: 'core.config.environment.unavailable',
              details: { effects: 'unknown' },
            },
          });
          expect(saveCalls.length).toBe(saveCallsBeforeLostReply + 1);
          expect(seedFamily).toHaveBeenCalledWith('user-environment-secrets');
          expect(reconciledRefresh).toHaveBeenCalledTimes(1);

          // 2c. Late-finishing async install: the daemon times out BEFORE the
          //     immediate reconciliation read sees the new file, then finishes
          //     installing shortly after. Active runtimes refresh immediately
          //     on the uncertain outcome (idempotent), and once the late
          //     install lands on disk, a subsequent read (async OR sync
          //     injection path) detects the advanced generation, reseeds the
          //     vault mirror, and refreshes active runtimes strictly once
          //     without replaying the write.
          seedFamily.mockClear();
          reconciledRefresh.mockClear();
          const saveCallsBeforeLate = saveCalls.length;
          const viewBeforeLate = await store.readEnvironmentConfigView();
          deferredCommitParams = sampleSaveParams();
          await expect(
            store.writeEnvironmentConfig({
              ...viewBeforeLate.data,
              environments: viewBeforeLate.data.environments.map((env) =>
                env.id === 'staging' ? { ...env, name: 'Late Install' } : env,
              ),
            }),
          ).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              code: 'core.config.environment.unavailable',
              details: { effects: 'unknown' },
            },
          });
          // Not yet visible during immediate reconciliation: vault not reseeded
          // yet, while active runtimes were refreshed once on uncertainty.
          expect(seedFamily).not.toHaveBeenCalled();
          expect(reconciledRefresh).toHaveBeenCalledTimes(1);
          // Simulate the in-flight daemon write finishing asynchronously now.
          const lateParams = deferredCommitParams;
          deferredCommitParams = null;
          await daemonStore.save(lateParams);
          // Observing the new generation via the REAL sync injection path
          // reconciles strictly once (never double-notifying on a later read).
          runtime.invalidateUserEnvironmentInjectionCache();
          const injectedAfterLate =
            runtime.resolveCodexRuntimeEnvironmentProfile({
              runtime: 'canopy',
            });
          expect(injectedAfterLate.environment.API_KEY).toBe('shh-secret');
          const afterLateRead = await store.readEnvironmentConfig();
          expect(
            afterLateRead.data.environments.find((env) => env.id === 'staging')
              ?.name,
          ).toBe('Late Install');
          expect(saveCalls.length).toBe(saveCallsBeforeLate + 1);
          expect(seedFamily).toHaveBeenCalledTimes(1);
          expect(seedFamily).toHaveBeenCalledWith('user-environment-secrets');
          expect(reconciledRefresh).toHaveBeenCalledTimes(2);

          // 2d. A stalled runtime refresh listener (e.g., Ollama RPC during a
          //     daemon stall) after an uncertain save must NOT block subsequent
          //     saves in `writeQueue`.
          let stalledRefreshEntered = false;
          const stopStalled = store.onEnvironmentConfigReconciledCommit(() => {
            stalledRefreshEntered = true;
            return new Promise<void>(() => undefined);
          });
          try {
            const viewBeforeStall = await store.readEnvironmentConfigView();
            failAfterCommitOnce = true;
            await expect(
              store.writeEnvironmentConfig({
                ...viewBeforeStall.data,
                environments: viewBeforeStall.data.environments.map((env) =>
                  env.id === 'staging'
                    ? { ...env, name: 'Before Stalled Refresh' }
                    : env,
                ),
              }),
            ).rejects.toMatchObject({
              payload: {
                kind: 'unavailable',
                code: 'core.config.environment.unavailable',
                details: { effects: 'unknown' },
              },
            });
            expect(stalledRefreshEntered).toBe(true);
            const viewAfterStall = await store.readEnvironmentConfigView();
            const recoveredSave = await store.writeEnvironmentConfig({
              ...viewAfterStall.data,
              environments: viewAfterStall.data.environments.map((env) =>
                env.id === 'staging'
                  ? { ...env, name: 'Queue Unblocked' }
                  : env,
              ),
            });
            expect(recoveredSave.ok).toBe(true);
            expect(
              recoveredSave.data.environments.find(
                (env) => env.id === 'staging',
              )?.name,
            ).toBe('Queue Unblocked');
          } finally {
            stopStalled();
          }
        } finally {
          stopObserver();
        }

        // 3. Legacy v1 `user-environment.json` migrates through the daemon when
        //    `<secure>/environments.json` is absent.
        await rm(secureFilePath, { force: true });
        await writeFile(
          legacyV1FilePath,
          JSON.stringify({
            version: 1,
            data: {
              uiMode: 'key-value',
              encrypted: Buffer.from(
                `enc:${JSON.stringify([{ key: 'V1_KEY', value: 'v1-val' }])}`,
                'utf8',
              ).toString('base64'),
            },
          }),
          'utf8',
        );
        const v1Read = await store.readEnvironmentConfig();
        expect(v1Read.data.environments[0]?.variables).toEqual([
          { key: 'V1_KEY', value: 'v1-val' },
        ]);
        expect(await readFile(secureFilePath, 'utf8')).toContain(
          '"version": 2',
        );
      });
    });

    it('routes environment-config:save through core.config.environment.save with zero local filesystem writers in main/lib/user-environment-store.ts', async () => {
      expect(IPC_CHANNELS.environmentConfigSave).toBe(
        'environment-config:save',
      );
      expect(CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION).toBe(
        'core.config.environment.save',
      );
      const storePath = resolve(
        __dirname,
        '../../lib/user-environment-store.ts',
      );
      const source = await readFile(storePath, 'utf8');
      expect(source).toContain('saveEnvironmentConfigInDaemon');
      expect(source).not.toMatch(
        /\b(writeFileAtomically|writeFile|mkdir|chmod|unlink|rename)\b/,
      );
    });
  });
}
