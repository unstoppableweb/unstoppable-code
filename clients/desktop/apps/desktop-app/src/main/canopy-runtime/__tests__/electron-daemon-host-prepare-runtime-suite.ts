import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as CorePlatform from '@canopy/core-platform';
import type {
  PlatformPermissionRequest,
  PlatformPermissionResult,
} from '@canopy/core-runtime';
import { classifyCanopyDescriptor } from '@canopy/core-client/node';
import type * as ElectronDaemonHost from '../electron-daemon-host';
import { releaseMocks } from './release-isolated-mocks';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

type PauseStage =
  | 'mkdir-dataRoot'
  | 'realpath-dataRoot'
  | 'privatePath-dataRoot'
  | 'mkdir-runtime'
  | 'realpath-runtime'
  | 'privatePath-runtime';

type CreatedElectronDaemonHost = Awaited<
  ReturnType<typeof ElectronDaemonHost.createElectronDaemonHost>
>;

interface PrepareRuntimeHarness {
  readonly dataRoot: string;
  readonly runtimeDirectory: string;
  readonly host: CreatedElectronDaemonHost;
  readonly events: string[];
  readonly permissions: PlatformPermissionRequest[];
  readonly mkdirCalls: string[];
  readonly endpointPrepareCalls: number[];
  armPause(stage: PauseStage): {
    readonly entered: Promise<void>;
    release(): void;
  };
  clearRecords(): void;
  cleanup(): void;
}

function pathLikeToString(
  target: Parameters<typeof NodeFsPromises.mkdir>[0],
): string {
  return typeof target === 'string' ? target : target.toString();
}

async function createPrepareRuntimeHarness(): Promise<PrepareRuntimeHarness> {
  const actualFsPromises =
    jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
  const actualCorePlatform = jest.requireActual<typeof CorePlatform>(
    '@canopy/core-platform',
  );
  const corePlatformMock = jest.requireMock<typeof CorePlatform>(
    '@canopy/core-platform',
  );

  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'can9912-prepruntime-guard-')),
  );
  const dataRoot = join(root, 'data');
  const runtimeDirectory = join(dataRoot, 'runtime');

  const events: string[] = [];
  const permissions: PlatformPermissionRequest[] = [];
  const mkdirCalls: string[] = [];
  const endpointPrepareCalls: number[] = [];

  let armed = false;
  let pausedStage: PauseStage | undefined;
  let enteredDeferred: Deferred<void> | undefined;
  let gateDeferred: Deferred<void> | undefined;

  const maybePause = async (stage: PauseStage): Promise<void> => {
    if (!armed || pausedStage !== stage || !enteredDeferred || !gateDeferred)
      return;
    const entered = enteredDeferred;
    const gate = gateDeferred;
    pausedStage = undefined;
    entered.resolve();
    await gate.promise;
  };

  jest.doMock('node:fs/promises', () => ({
    ...actualFsPromises,
    mkdir: async (
      target: Parameters<typeof actualFsPromises.mkdir>[0],
      options?: Parameters<typeof actualFsPromises.mkdir>[1],
    ): ReturnType<typeof actualFsPromises.mkdir> => {
      const targetPath = pathLikeToString(target);
      if (armed) {
        mkdirCalls.push(targetPath);
        if (targetPath === dataRoot) {
          events.push('mkdir-dataRoot');
          await maybePause('mkdir-dataRoot');
        } else if (targetPath === runtimeDirectory) {
          events.push('mkdir-runtime');
          await maybePause('mkdir-runtime');
        }
      }
      return actualFsPromises.mkdir(target, options);
    },
    realpath: async (
      target: Parameters<typeof actualFsPromises.realpath>[0],
      options?: Parameters<typeof actualFsPromises.realpath>[1],
    ): ReturnType<typeof actualFsPromises.realpath> => {
      const targetPath = pathLikeToString(target);
      if (armed) {
        if (targetPath === dataRoot) {
          events.push('realpath-dataRoot');
          await maybePause('realpath-dataRoot');
          return dataRoot;
        }
        if (targetPath === runtimeDirectory) {
          events.push('realpath-runtime');
          await maybePause('realpath-runtime');
          return runtimeDirectory;
        }
      }
      return actualFsPromises.realpath(target, options);
    },
  }));

  jest.doMock('../daemon-start-diagnostics', () => ({
    createDaemonStartDiagnostics: (): {
      endpoint: () => void;
      wrap: <T>(services: T) => T;
      dispose: () => void;
    } => ({
      endpoint: (): void => undefined,
      wrap: <T>(services: T): T => services,
      dispose: (): void => undefined,
    }),
  }));

  const osSpy = jest
    .spyOn(corePlatformMock, 'hostPlatformOperatingSystem')
    .mockReturnValue('darwin');
  const servicesSpy = jest
    .spyOn(corePlatformMock, 'hostPlatformServices')
    .mockImplementation(
      (
        ...args: Parameters<typeof actualCorePlatform.hostPlatformServices>
      ): ReturnType<typeof actualCorePlatform.hostPlatformServices> => {
        const base = actualCorePlatform.hostPlatformServices(...args);
        return {
          ...base,
          paths: {
            ...base.paths,
            runtimeDirectory: ({ dataRoot: currentRoot }): string =>
              join(currentRoot, 'runtime'),
          },
          secureFiles: {
            ...base.secureFiles,
            permissions: async (
              request: PlatformPermissionRequest,
            ): Promise<PlatformPermissionResult> => {
              if (armed) {
                permissions.push(request);
                if (request.path === dataRoot) {
                  events.push('privatePath-dataRoot');
                  await maybePause('privatePath-dataRoot');
                } else if (request.path === runtimeDirectory) {
                  events.push('privatePath-runtime');
                  await maybePause('privatePath-runtime');
                }
              }
              return { state: 'private' };
            },
          },
          endpoints:
            base.endpoints.semantics === 'filesystem-socket'
              ? {
                  ...base.endpoints,
                  prepare: (): Promise<void> => {
                    if (armed) {
                      events.push('prepareEndpoint');
                      endpointPrepareCalls.push(
                        endpointPrepareCalls.length + 1,
                      );
                    }
                    return Promise.resolve();
                  },
                }
              : base.endpoints,
          supervision: {
            ...base.supervision,
            inspectProcess: (): Promise<{
              readonly state: 'running';
              readonly startIdentity: string;
            }> =>
              Promise.resolve({
                state: 'running',
                startIdentity: 'test-self-start-identity',
              }),
          },
        };
      },
    );

  let host: CreatedElectronDaemonHost | undefined;

  const cleanup = (): void => {
    armed = false;
    servicesSpy.mockRestore();
    osSpy.mockRestore();
    // The factories share this scope, which holds the isolated host graph.
    releaseMocks(['node:fs/promises', '../daemon-start-diagnostics']);
    host = undefined;
    rmSync(root, { recursive: true, force: true });
  };

  try {
    await jest.isolateModulesAsync(async () => {
      const { createElectronDaemonHost } =
        await import('../electron-daemon-host');
      host = await createElectronDaemonHost({
        dataRoot,
        executable: '/usr/bin/false',
        migration: undefined,
      });
    });
  } catch (error) {
    cleanup();
    throw error;
  }

  if (!host) {
    cleanup();
    throw new Error('Expected createElectronDaemonHost to resolve a host.');
  }

  armed = true;

  return {
    dataRoot,
    runtimeDirectory,
    host,
    events,
    permissions,
    mkdirCalls,
    endpointPrepareCalls,
    armPause(stage: PauseStage): {
      readonly entered: Promise<void>;
      release(): void;
    } {
      pausedStage = stage;
      enteredDeferred = createDeferred<void>();
      gateDeferred = createDeferred<void>();
      const gate = gateDeferred;
      return {
        entered: enteredDeferred.promise,
        release: (): void => gate.resolve(),
      };
    },
    clearRecords(): void {
      events.length = 0;
      permissions.length = 0;
      mkdirCalls.length = 0;
      endpointPrepareCalls.length = 0;
    },
    cleanup,
  };
}

export function registerElectronDaemonHostPrepareRuntimeSuite(): void {
  describe('electron-daemon-host prepareRuntime teardown/abort guard (CAN-9912)', () => {
    it('does not recreate data/runtime when classifyCanopyDescriptor aborts while privatePath(dataRoot) is in flight', async () => {
      const harness = await createPrepareRuntimeHarness();
      try {
        const pause = harness.armPause('privatePath-dataRoot');
        const controller = new AbortController();

        const classifyPromise = classifyCanopyDescriptor({
          source: harness.host.launch.ports.descriptor,
          supervisor: harness.host.launch.ports.supervisor,
          protocolVersions: [1],
          signal: controller.signal,
        });

        await pause.entered;

        // Teardown aborts the caller signal; classifyCanopyDescriptor settles
        // immediately while prepareRuntime is still awaiting privatePath(dataRoot).
        controller.abort(new Error('teardown'));
        await expect(classifyPromise).rejects.toMatchObject({
          payload: { kind: 'cancelled' },
        });

        // Teardown removes the data root while the late prepareRuntime resumes.
        rmSync(harness.dataRoot, { recursive: true, force: true });
        harness.clearRecords();

        pause.release();
        await flushMicrotasks();

        expect(harness.mkdirCalls).toEqual([]);
        expect(harness.endpointPrepareCalls).toEqual([]);
        expect(existsSync(harness.runtimeDirectory)).toBe(false);
        expect(existsSync(harness.dataRoot)).toBe(false);
      } finally {
        harness.cleanup();
      }
    });

    it.each<PauseStage>([
      'mkdir-dataRoot',
      'realpath-dataRoot',
      'privatePath-dataRoot',
      'mkdir-runtime',
      'realpath-runtime',
      'privatePath-runtime',
    ])('stops before any later step when aborted during %s', async (stage) => {
      const harness = await createPrepareRuntimeHarness();
      try {
        const pause = harness.armPause(stage);
        const controller = new AbortController();

        const readPromise = harness.host.launch.ports.descriptor.read(
          controller.signal,
        );

        await pause.entered;
        controller.abort(new Error(`aborted during ${stage}`));
        harness.clearRecords();

        pause.release();
        await expect(readPromise).rejects.toThrow(`aborted during ${stage}`);
        await flushMicrotasks();

        expect(harness.events).toEqual([]);
        expect(harness.mkdirCalls).toEqual([]);
        expect(harness.endpointPrepareCalls).toEqual([]);
      } finally {
        harness.cleanup();
      }
    });

    it('awaits and aborts an in-flight prepareRuntime on host.dispose() and refuses late prepareRuntime calls', async () => {
      const harness = await createPrepareRuntimeHarness();
      try {
        const pause = harness.armPause('privatePath-dataRoot');
        const readPromise = harness.host.launch.ports.descriptor.read(
          new AbortController().signal,
        );

        await pause.entered;

        let disposeSettled = false;
        const disposePromise = harness.host.dispose().then(() => {
          disposeSettled = true;
        });

        await flushMicrotasks();
        expect(disposeSettled).toBe(false);

        rmSync(harness.dataRoot, { recursive: true, force: true });
        harness.clearRecords();

        pause.release();
        await disposePromise;
        expect(disposeSettled).toBe(true);
        await expect(readPromise).rejects.toMatchObject({
          payload: { kind: 'cancelled' },
        });
        expect(harness.mkdirCalls).toEqual([]);
        expect(harness.endpointPrepareCalls).toEqual([]);
        expect(existsSync(harness.runtimeDirectory)).toBe(false);

        // A late prepareRuntime after dispose must fail closed without creating dirs.
        await expect(
          harness.host.launch.ports.descriptor.read(
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'cancelled' },
        });
        expect(harness.mkdirCalls).toEqual([]);
        expect(existsSync(harness.dataRoot)).toBe(false);
        expect(existsSync(harness.runtimeDirectory)).toBe(false);
      } finally {
        harness.cleanup();
      }
    });

    describe('electron-daemon-access teardown', () => {
      // Each isolated access module pulls in main's dependency graph. Release
      // the spies that would otherwise retain every generation until file end.
      afterEach(() => {
        jest.restoreAllMocks();
      });

      // CAN-10787: a service daemon is never stopped; its manager updates it.
      it.each(['sent', 'unconfirmed', 'service_lifetime'] as const)(
        'own-daemon update stop after update-install quit drains connections returns %s (CAN-8315)',
        async (expected) => {
          const harness = await createPrepareRuntimeHarness();
          const send = jest.fn((): string => 'sent');
          jest.doMock('../daemon-stop-signal', () => ({
            stopsOwnDaemonBeforeUpdateInstall: (): boolean => true,
            sendDaemonStopSignal: send,
          }));
          try {
            await jest.isolateModulesAsync(async () => {
              const hosts = await import('../electron-daemon-host');
              const create = jest
                .spyOn(hosts, 'createElectronDaemonHost')
                .mockResolvedValue(harness.host);
              const access = await import('../electron-daemon-access');
              const update = await import('../own-daemon-update-stop');
              const { createPlatformEndpointServices } =
                await import('@canopy/core-platform');
              const endpoint = createPlatformEndpointServices('darwin').address(
                {
                  dataRoot: harness.dataRoot,
                  endpointName: 'core',
                },
              );
              const { launch } = await access.getElectronDaemonHost();
              const inspect = jest.spyOn(
                launch.ports.supervisor,
                'inspectProcess',
              );
              const pause = harness.armPause('privatePath-runtime');
              const initial = launch.ports.descriptor.read(
                new AbortController().signal,
              );
              await pause.entered;
              const descriptor = {
                version: 1,
                pid: 8315,
                startIdentity: 'test-self-start-identity',
                buildVersion: '0.0.0-test',
                protocolRange: { min: 1, max: 1 },
                endpoint: { kind: 'socket', path: endpoint.path },
                tokenRef: join(
                  harness.runtimeDirectory,
                  'core-00000000-0000-0000-0000-000000000001.token',
                ),
                ...(expected === 'service_lifetime' && {
                  lifetime: 'service',
                }),
              };
              const file = join(harness.runtimeDirectory, 'core.json');
              await writeFile(file, JSON.stringify(descriptor), {
                mode: 0o600,
              });
              pause.release();
              await expect(initial).resolves.toEqual(descriptor);

              update.noteUpdateInstallQuit();
              await access.disposeElectronDaemonConnections();
              harness.clearRecords();
              if (expected === 'unconfirmed')
                inspect.mockResolvedValueOnce({ startIdentity: 'reused-pid' });
              await expect(
                update.stopOwnDaemonBeforeUpdateInstall(),
              ).resolves.toBe(expected);
              if (expected === 'sent') {
                expect(send).toHaveBeenCalledTimes(1);
                expect(send).toHaveBeenCalledWith(descriptor.pid);
              } else expect(send).not.toHaveBeenCalled();
              if (expected === 'service_lifetime')
                expect(inspect).not.toHaveBeenCalled();
              else
                expect(inspect).toHaveBeenCalledWith(
                  descriptor.pid,
                  expect.anything(),
                );
              // One read, then the confirmation's re-read before a signal.
              expect(
                harness.permissions.filter((request) => request.path === file),
              ).toHaveLength(expected === 'service_lifetime' ? 1 : 2);
              expect(
                harness.permissions.every(
                  (request) => request.action === 'verify',
                ),
              ).toBe(true);
              expect(harness.mkdirCalls).toEqual([]);
              expect(harness.endpointPrepareCalls).toEqual([]);
              expect(access.peekElectronDaemonHost()).toBeUndefined();
              expect(create).toHaveBeenCalledTimes(1);
            });
          } finally {
            releaseMocks(['../daemon-stop-signal']);
            harness.cleanup();
          }
        },
      );

      it('retires a host that finishes setup after W5 recovery began', async () => {
        const harness = await createPrepareRuntimeHarness();
        try {
          await jest.isolateModulesAsync(async () => {
            const hosts = await import('../electron-daemon-host');
            const started = createDeferred<void>();
            const setup = createDeferred<CreatedElectronDaemonHost>();
            jest
              .spyOn(hosts, 'createElectronDaemonHost')
              .mockImplementation(() => {
                started.resolve();
                return setup.promise;
              });
            const { getElectronDaemonHealth } =
              await import('../electron-daemon-health');
            const access = await import('../electron-daemon-access');
            const pending = access.getElectronDaemonHost();
            await started.promise;
            getElectronDaemonHealth().beginRecovery();
            setup.resolve(harness.host);
            await expect(pending).rejects.toMatchObject({
              payload: { kind: 'cancelled' },
            });
            expect(access.peekElectronDaemonHost()).toBeUndefined();
            await expect(
              harness.host.launch.ports.descriptor.read(
                new AbortController().signal,
              ),
            ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
            expect(harness.mkdirCalls).toEqual([]);
          });
        } finally {
          harness.cleanup();
        }
      });

      it.each(['quit', 'W5 recovery', 'W5 recovery then quit'])(
        'drains a signal-less probe on %s without recreating data/runtime',
        async (path) => {
          const harness = await createPrepareRuntimeHarness();
          try {
            await jest.isolateModulesAsync(async () => {
              const hosts = await import('../electron-daemon-host');
              const create = hosts.createElectronDaemonHost;
              jest
                .spyOn(hosts, 'createElectronDaemonHost')
                .mockImplementation(() =>
                  create({
                    dataRoot: harness.dataRoot,
                    executable: '/usr/bin/false',
                    migration: undefined,
                  }),
                );
              const health = await import('../electron-daemon-health');
              const current = health.getElectronDaemonHealth();
              const getHealth = jest.spyOn(health, 'getElectronDaemonHealth');
              const access = await import('../electron-daemon-access');
              const { probeCanopyDaemon } =
                await import('@canopy/core-client/node');
              const trusted = await access.getElectronDaemonHost();
              const pause = harness.armPause('privatePath-dataRoot');
              // Discovery supplies its own deadline signal. The caller has no
              // controller for either teardown path to cancel.
              const probe = probeCanopyDaemon({
                ...trusted.launch,
                connect: (): Promise<never> =>
                  Promise.reject(new Error('Unexpected dial')),
                dispose: () => undefined,
              }).catch((error: unknown) => error);
              await pause.entered;

              if (path !== 'quit') current.beginRecovery();
              let drained = false;
              const shutdown =
                path === 'W5 recovery'
                  ? undefined
                  : access.disposeElectronDaemonConnections().then(() => {
                      drained = true;
                    });
              await flushMicrotasks();
              const finishedEarly = drained;
              const cached = access.peekElectronDaemonHost();
              rmSync(harness.dataRoot, { recursive: true, force: true });
              harness.clearRecords();
              pause.release();
              const result = await probe;
              await shutdown;

              expect(harness.mkdirCalls).toEqual([]);
              expect(existsSync(harness.dataRoot)).toBe(false);
              expect(result).toMatchObject({
                payload: { details: { portKind: 'cancelled' } },
              });
              expect(finishedEarly).toBe(false);
              expect(cached).toBeUndefined();

              if (path === 'W5 recovery') {
                // A recovery signal is terminal for its health generation.
                getHealth.mockReturnValue(
                  health.createElectronDaemonHealth({
                    info: jest.fn(),
                    warn: jest.fn(),
                  }),
                );
                const fresh = await access.getElectronDaemonHost();
                expect(fresh).not.toBe(trusted);
                await expect(
                  fresh.launch.ports.descriptor.read(
                    new AbortController().signal,
                  ),
                ).resolves.toBeNull();
                expect(existsSync(harness.runtimeDirectory)).toBe(true);
                await access.disposeElectronDaemonConnections();
              }
            });
          } finally {
            harness.cleanup();
          }
        },
      );
    });

    it('keeps normal prepareRuntime behaviour when not aborted or disposed', async () => {
      const harness = await createPrepareRuntimeHarness();
      try {
        const result = await harness.host.launch.ports.descriptor.read(
          new AbortController().signal,
        );
        expect(result).toBeNull();
        expect(harness.events.slice(0, 7)).toEqual([
          'mkdir-dataRoot',
          'realpath-dataRoot',
          'privatePath-dataRoot',
          'mkdir-runtime',
          'realpath-runtime',
          'privatePath-runtime',
          'prepareEndpoint',
        ]);
        expect(existsSync(harness.runtimeDirectory)).toBe(true);
      } finally {
        harness.cleanup();
      }
    });
  });
}
