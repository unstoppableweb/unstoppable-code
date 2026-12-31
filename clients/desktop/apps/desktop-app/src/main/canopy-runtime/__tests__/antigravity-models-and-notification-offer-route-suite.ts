import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import type {
  CanopyJsonValue,
  ConfigDocumentGetResult,
  ConfigNotificationOfferMigrateResult,
  WorkerAntigravityModelsDiscoverResult,
} from '@canopy/protocol/canopy-core';
import {
  buildAntigravityDiscoveryExecution,
  DAEMON_ANTIGRAVITY_MODELS_PLATFORMS,
  discoverAntigravityModelsInDaemon,
} from '../../antigravity/daemon-models-route';
import {
  createPreferenceOutboxPort,
  PreferenceOutboxStore,
} from '../../lib/preference-outbox';
import {
  createDaemonPreferencesRoute,
  type PreferencesDocumentSessionClient,
} from '../daemon-preferences-route';
import {
  createDaemonPreferencesClient,
  type PreferencesDocumentRoute,
} from '../preferences-daemon-client';

interface TestStoredPrefs {
  readonly osNotifications?: { readonly enabled: boolean };
  readonly osNotificationOfferAnsweredAt?: string;
  readonly branchNameCustomPrefix?: string;
}

const TEST_CODEC = {
  defaults: {
    osNotifications: { enabled: false },
    osNotificationOfferAnsweredAt: undefined,
    branchNameCustomPrefix: 'feat/',
  } as TestStoredPrefs,
  normalize: (raw: unknown): TestStoredPrefs => {
    const obj = typeof raw === 'object' && raw !== null ? raw : {};
    const rawNotif: unknown = Reflect.get(obj, 'osNotifications');
    const enabled =
      typeof rawNotif === 'object' &&
      rawNotif !== null &&
      Reflect.get(rawNotif, 'enabled') === true;
    const answeredAt: unknown = Reflect.get(
      obj,
      'osNotificationOfferAnsweredAt',
    );
    const branchNameCustomPrefix: unknown = Reflect.get(
      obj,
      'branchNameCustomPrefix',
    );
    return {
      osNotifications: { enabled },
      ...(typeof answeredAt === 'string'
        ? { osNotificationOfferAnsweredAt: answeredAt }
        : {}),
      branchNameCustomPrefix:
        typeof branchNameCustomPrefix === 'string'
          ? branchNameCustomPrefix
          : 'feat/',
    };
  },
  project: (stored: TestStoredPrefs): TestStoredPrefs => stored,
};

function makeDoc(
  stored: Record<string, CanopyJsonValue>,
  revisionChar: string,
  overrides: Partial<ConfigDocumentGetResult> = {},
): ConfigDocumentGetResult {
  return {
    revision: `sha256:${revisionChar.repeat(64)}`,
    value: stored,
    stored,
    enforcedPaths: [],
    loadError: null,
    legacyClientLocal: { kind: 'read', values: {} },
    ...overrides,
  };
}

export function registerAntigravityModelsAndNotificationOfferRouteSuite(): void {
  describe('preferences:load daemon routes: core.config.document.get, core.config.document.migrateNotificationOffer & worker.agent.provider.antigravityRuntime.discoverModels (CAN-9912)', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    });

    it('enables Antigravity model discovery on darwin, linux, and win32', () => {
      expect(DAEMON_ANTIGRAVITY_MODELS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('forwards narrowly scoped PATH and ANTIGRAVITY_EXECUTABLE in discovery _execution without secrets', () => {
      const darwinExec = buildAntigravityDiscoveryExecution('darwin', {
        PATH: '/opt/homebrew/bin:/usr/bin',
        ANTIGRAVITY_EXECUTABLE: '/opt/homebrew/bin/agy',
        GEMINI_API_KEY: 'secret-key',
        NODE_OPTIONS: '--inspect',
        HOME: '/Users/alice',
      });
      expect(darwinExec).toEqual({
        childEnvironment: {
          PATH: '/opt/homebrew/bin:/usr/bin',
          ANTIGRAVITY_EXECUTABLE: '/opt/homebrew/bin/agy',
        },
      });

      const winExec = buildAntigravityDiscoveryExecution('win32', {
        Path: 'C:\\Tools;C:\\Windows\\System32',
        antigravity_executable: 'C:\\Tools\\agy.exe',
        GOOGLE_API_KEY: 'secret',
      });
      expect(winExec).toEqual({
        childEnvironment: {
          PATH: 'C:\\Tools;C:\\Windows\\System32',
          ANTIGRAVITY_EXECUTABLE: 'C:\\Tools\\agy.exe',
        },
      });
    });

    it('fails closed when daemon health is latched, propagates deadlineAt + operationId + _execution, and sends remote cancel on abort', async () => {
      await expect(
        discoverAntigravityModelsInDaemon(
          { recheck: true },
          {
            os: () => 'win32',
            isLatched: () => true,
          },
        ),
      ).rejects.toThrow(
        "background service couldn't discover Antigravity models",
      );

      const calls: Array<{
        name: string;
        params: unknown;
        options?: unknown;
      }> = [];
      const expected: WorkerAntigravityModelsDiscoverResult = {
        available: true,
        signIn: 'connected',
        discovery: 'ready',
        entries: [
          {
            id: 'antigravity:gemini-4-neon',
            rawModelId: 'gemini-4-neon',
            label: 'Gemini 4 Neon',
            supportedThinkingLevels: ['medium', 'high'],
          },
        ],
        skipped: [],
        planLabel: 'Google AI Pro',
      };
      const opId = '00000000-0000-4000-8000-000000000123';
      const fixedNow = Date.parse('2026-12-19T12:00:00.000Z');
      const fakeClient = {
        instruction: (
          name: string,
          params: unknown,
          options?: unknown,
        ): Promise<WorkerAntigravityModelsDiscoverResult> => {
          calls.push({ name, params, options });
          return Promise.resolve(expected);
        },
      };
      const result = await discoverAntigravityModelsInDaemon(
        { recheck: true, deadlineMs: 45_000 },
        {
          os: () => 'win32',
          isLatched: () => false,
          now: () => fixedNow,
          createOperationId: () => opId,
          discoveryExecution: () => ({
            childEnvironment: { PATH: 'C:\\Tools' },
          }),
          getClient: () => Promise.resolve(fakeClient as never),
        },
      );
      expect(result).toEqual(expected);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.name).toBe(
        'worker.agent.provider.antigravityRuntime.discoverModels',
      );
      expect(calls[0]?.params).toEqual({ recheck: true, operationId: opId });
      expect(calls[0]?.options).toMatchObject({
        metadata: { deadlineAt: '2026-12-19T12:00:45.000Z' },
        execution: { childEnvironment: { PATH: 'C:\\Tools' } },
      });

      // Aborting an in-flight discovery sends remote cancel with the same operationId.
      const cancelOpId = '00000000-0000-4000-8000-000000000456';
      const cancelCalls: Array<{ name: string; params: unknown }> = [];
      const controller = new AbortController();
      const abortingClient = {
        instruction: (
          name: string,
          params: unknown,
          callOptions?: { signal?: AbortSignal },
        ): Promise<unknown> => {
          cancelCalls.push({ name, params });
          if (name === 'worker.agent.provider.antigravityRuntime.cancel') {
            return Promise.resolve({ cancelled: true });
          }
          return new Promise((_resolve, reject) => {
            callOptions?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        },
      };

      const inFlight = discoverAntigravityModelsInDaemon(
        { signal: controller.signal },
        {
          os: () => 'darwin',
          isLatched: () => false,
          createOperationId: () => cancelOpId,
          discoveryExecution: () => undefined,
          getClient: () => Promise.resolve(abortingClient as never),
        },
      );
      await Promise.resolve();
      await Promise.resolve();
      controller.abort();
      await expect(inFlight).rejects.toThrow(/Aborted/);
      expect(cancelCalls).toEqual([
        {
          name: 'worker.agent.provider.antigravityRuntime.discoverModels',
          params: { operationId: cancelOpId },
        },
        {
          name: 'worker.agent.provider.antigravityRuntime.cancel',
          params: { operationId: cancelOpId },
        },
      ]);
    });

    it('routes migrateNotificationOffer through the production PreferenceOutboxPort wrapper with serialization, pending-save drain/overlay, recovery latch, and adoptDiscovered baseline', async () => {
      const migratedDoc = makeDoc(
        {
          osNotifications: { enabled: true },
          osNotificationOfferAnsweredAt: '2026-12-19T00:00:00.000Z',
          branchNameCustomPrefix: 'fix/',
        },
        'a',
      );

      const instructionCalls: Array<{ name: string; params: unknown }> = [];
      const migrateResult: ConfigNotificationOfferMigrateResult = {
        migrated: true,
        document: migratedDoc,
      };
      const fakeSession = {
        signal: new AbortController().signal,
        query: (): Promise<ConfigDocumentGetResult> =>
          Promise.resolve(migratedDoc),
        instruction: (
          name: string,
          params: unknown,
        ): Promise<ConfigNotificationOfferMigrateResult> => {
          instructionCalls.push({ name, params });
          return Promise.resolve(migrateResult);
        },
        stream: (): Promise<never> => Promise.reject(new Error('unused')),
      };

      const route = createDaemonPreferencesRoute({
        clientInstanceId: 'electron-main:preferences',
        ownerClientInstanceId: 'electron-main:owner',
        client: (): PreferencesDocumentSessionClient =>
          fakeSession as unknown as PreferencesDocumentSessionClient,
        ownerClient: (): Promise<never> => Promise.reject(new Error('unused')),
        onReconnect: (): (() => void) => (): void => {},
        log: { warn: (): void => {} },
      });

      const returnedDoc = await route.migrateNotificationOffer?.();
      expect(returnedDoc).toEqual(migratedDoc);
      expect(instructionCalls).toEqual([
        { name: 'core.config.document.migrateNotificationOffer', params: {} },
      ]);
      await route.close();

      // Test through the actual PreferenceOutboxPort production wrapper:
      // 1) Offline save queues into the outbox.
      // 2) While daemon is unavailable, migrateNotificationOffer serves the
      //    disk projection + pending overlay without writing locally.
      // 3) Once daemon reconnects, migrateNotificationOffer drains the queued
      //    save BEFORE calling route.migrateNotificationOffer on the daemon.
      const outboxDir = await mkdtemp(join(tmpdir(), 'canopy-outbox-mig-'));
      tempDirs.push(outboxDir);
      let daemonAvailable = false;
      const callOrder: string[] = [];
      let serverState: Record<string, CanopyJsonValue> = {
        osNotifications: { enabled: true },
        branchNameCustomPrefix: 'feat/',
      };
      let revisionTick = 1;
      const unavailableErr = (): CanopyClientError =>
        new CanopyClientError({
          kind: 'unavailable',
          message: 'Daemon unavailable',
          retry: { kind: 'never' },
        });

      const mockRoute: PreferencesDocumentRoute = {
        clientInstanceId: 'electron-main:preferences',
        session: () => (daemonAvailable ? fakeSession : null),
        get: () => {
          if (!daemonAvailable) return Promise.reject(unavailableErr());
          callOrder.push('get');
          return Promise.resolve(
            makeDoc({ ...serverState }, String(revisionTick)),
          );
        },
        migrateNotificationOffer: () => {
          if (!daemonAvailable) return Promise.reject(unavailableErr());
          callOrder.push('migrateNotificationOffer');
          if (
            (serverState.osNotifications as { enabled?: boolean } | undefined)
              ?.enabled === true &&
            serverState.osNotificationOfferAnsweredAt === undefined
          ) {
            serverState = {
              ...serverState,
              osNotificationOfferAnsweredAt: '2026-12-19T12:34:56.000Z',
            };
            revisionTick += 1;
          }
          return Promise.resolve(
            makeDoc({ ...serverState }, String(revisionTick)),
          );
        },
        update: (params) => {
          if (!daemonAvailable) return Promise.reject(unavailableErr());
          callOrder.push('update');
          serverState = { ...serverState, ...params.patch };
          revisionTick += 1;
          return Promise.resolve({
            ...makeDoc({ ...serverState }, String(revisionTick)),
            dropped: [],
          });
        },
        ownerUpdate: () => Promise.reject(new Error('unused')),
        acknowledgeLoadError: () =>
          Promise.resolve({ acknowledged: false, loadError: null }),
        subscribe: () => (): void => {},
      };

      const outbox = createPreferenceOutboxPort<TestStoredPrefs>({
        createClient: (seam) =>
          createDaemonPreferencesClient<TestStoredPrefs>({
            route: mockRoute,
            codec: TEST_CODEC,
            paths: {
              document: join(outboxDir, 'preferences.json'),
              lastGood: join(outboxDir, 'preferences.last-good.json'),
            },
            hooks: seam.hooks,
            applyForeignCommit: seam.applyForeignCommit,
            onWritesOpened: seam.onWritesOpened,
            onSnapshotChanged: seam.onSnapshotChanged,
            beforeDiscoveredServed: seam.beforeDiscoveredServed,
            log: { error: (): void => {} },
          }),
        codec: TEST_CODEC,
        store: new PreferenceOutboxStore(() => outboxDir),
        readProjection: () =>
          Promise.resolve({
            kind: 'read',
            source: 'primary',
            preferences: {
              osNotifications: { enabled: true },
              branchNameCustomPrefix: 'feat/',
            },
          }),
        usageDataKeys: [],
        warn: (): void => {},
        log: { error: (): void => {} },
      });

      try {
        expect(typeof outbox.migrateNotificationOffer).toBe('function');

        // Queue a pending domain save while offline.
        await outbox.update(
          () => ({ branchNameCustomPrefix: 'fix/' }),
          undefined,
          {
            route: 'caller',
          },
        );
        expect(outbox.pending()).toBe(1);

        // Offline cold-load migration serves disk + pending overlay, never writes locally.
        const offlineLoaded = await outbox.migrateNotificationOffer();
        expect(offlineLoaded.branchNameCustomPrefix).toBe('fix/');
        expect(offlineLoaded.osNotificationOfferAnsweredAt).toBeUndefined();
        expect(callOrder).toEqual([]);

        // Reconnect daemon: migrateNotificationOffer drains the queued save
        // FIRST, then runs daemon migrateNotificationOffer.
        daemonAvailable = true;
        const onlineLoaded = await outbox.migrateNotificationOffer();
        expect(outbox.pending()).toBe(0);
        expect(onlineLoaded.branchNameCustomPrefix).toBe('fix/');
        expect(onlineLoaded.osNotificationOfferAnsweredAt).toBe(
          '2026-12-19T12:34:56.000Z',
        );
        const updateIdx = callOrder.indexOf('update');
        const migrateIdx = callOrder.indexOf('migrateNotificationOffer');
        expect(updateIdx).toBeGreaterThanOrEqual(0);
        expect(migrateIdx).toBeGreaterThan(updateIdx);
      } finally {
        outbox.dispose();
      }
    });

    it('preserves pre-invalidation baseline via adoptDiscovered when migrateNotificationOffer runs after a failed refresh', async () => {
      const beforeDoc = makeDoc(
        { osNotifications: { enabled: true }, branchNameCustomPrefix: 'feat/' },
        '1',
      );
      const afterDoc = makeDoc(
        {
          osNotifications: { enabled: true },
          osNotificationOfferAnsweredAt: '2026-12-19T00:00:00.000Z',
          branchNameCustomPrefix: 'fix/',
        },
        '2',
      );
      let failGet = false;
      const discoveredDiffs: Array<{
        previous: TestStoredPrefs;
        next: TestStoredPrefs;
      }> = [];
      const liveSession = {
        signal: new AbortController().signal,
        query: (): Promise<never> => Promise.reject(new Error('unused')),
        instruction: (): Promise<never> => Promise.reject(new Error('unused')),
        stream: (): Promise<never> => Promise.reject(new Error('unused')),
      };
      const client = createDaemonPreferencesClient<TestStoredPrefs>({
        route: {
          clientInstanceId: 'electron-main:preferences',
          session: () => liveSession,
          get: () =>
            failGet
              ? Promise.reject(new Error('transient refresh failure'))
              : Promise.resolve(beforeDoc),
          migrateNotificationOffer: () => Promise.resolve(afterDoc),
          update: () => Promise.reject(new Error('unused')),
          ownerUpdate: () => Promise.reject(new Error('unused')),
          acknowledgeLoadError: () =>
            Promise.resolve({ acknowledged: false, loadError: null }),
          subscribe: () => (): void => {},
        },
        codec: TEST_CODEC,
        paths: {
          document: '/data/preferences.json',
          lastGood: '/data/preferences.last-good.json',
        },
        beforeDiscoveredServed: (previous, next) => {
          discoveredDiffs.push({ previous, next });
        },
        log: { error: (): void => {} },
      });

      try {
        await client.read('persisted');
        failGet = true;
        // Failed refresh drops cached snapshot into invalidatedBaseline.
        await client.refresh?.();
        expect(client.acknowledged()).toBeNull();

        // Subsequent migrateNotificationOffer uses adoptDiscovered and preserves
        // the pre-invalidation baseline diff.
        const migrated = await client.migrateNotificationOffer?.();
        expect(migrated?.branchNameCustomPrefix).toBe('fix/');
        expect(migrated?.osNotificationOfferAnsweredAt).toBe(
          '2026-12-19T00:00:00.000Z',
        );
        expect(discoveredDiffs).toHaveLength(1);
        expect(discoveredDiffs[0]?.previous.branchNameCustomPrefix).toBe(
          'feat/',
        );
        expect(discoveredDiffs[0]?.next.branchNameCustomPrefix).toBe('fix/');
      } finally {
        client.dispose();
      }
    });
  });
}
