/**
 * CAN-9912 L6 row 33 (`account-proxy:session-accounts`): the desktop route for
 * session-account attribution on core-daemon. Routes on darwin, linux and
 * win32 as the launching desktop's proven peer, forwards recorded responses,
 * replays the session snapshot cleanly on daemon restart or missed records,
 * enriches display labels from fresh lookup facts, and fails closed when the
 * daemon is latched, unreachable or serves another data root.
 */
import { createAccountProxySessionAttributionStore } from '@canopy/core-runtime/node/account-proxy/session-attribution';
import type { AccountProxyPinState } from '@canopy/protocol/canopy-core';
import type { daemonAccountProxy } from '../../lib/daemon-account-proxy-route';
import type * as RouteModule from '../../lib/daemon-account-proxy-session-accounts-route';

type Platform = 'darwin' | 'linux' | 'win32';

const DATA = '/data/canopy';

interface Call {
  readonly kind: 'query' | 'instruction';
  readonly name: string;
  readonly params: Record<string, unknown>;
}

interface HarnessOptions {
  readonly platform?: Platform;
  readonly latched?: boolean;
  readonly daemonDataRoot?: string;
  readonly unreachable?: boolean;
  readonly store?: ReturnType<typeof createAccountProxySessionAttributionStore>;
}

async function harness(options: HarnessOptions = {}): Promise<{
  readonly settings: typeof daemonAccountProxy;
  readonly route: typeof RouteModule;
  readonly calls: Call[];
  readonly callers: unknown[];
  readonly store: ReturnType<typeof createAccountProxySessionAttributionStore>;
}> {
  const calls: Call[] = [];
  const callers: unknown[] = [];
  const store = options.store ?? createAccountProxySessionAttributionStore();
  const client = {
    query: (
      name: string,
      params: { readonly sessionId: string },
    ): Promise<unknown> => {
      calls.push({ kind: 'query', name, params });
      return Promise.resolve(store.list(params.sessionId));
    },
    instruction: (
      name: string,
      params: Parameters<typeof store.record>[0],
    ): Promise<unknown> => {
      calls.push({ kind: 'instruction', name, params });
      if (name === 'core.integration.accountProxy.desktop.connect')
        return Promise.resolve({ ok: false, code: 'unexpected' });
      return Promise.resolve(store.record(params));
    },
  };
  let settings: typeof daemonAccountProxy | undefined;
  let loaded: typeof RouteModule | undefined;
  await jest.isolateModulesAsync(async () => {
    const actualPlatform: Record<string, unknown> = jest.requireActual(
      '@canopy/core-platform',
    );
    jest.doMock(
      '@canopy/core-platform',
      (): Record<string, unknown> => ({
        ...actualPlatform,
        hostPlatformOperatingSystem: (): Platform =>
          options.platform ?? 'linux',
      }),
    );
    jest.doMock(
      '../electron-daemon-access',
      (): Record<string, unknown> => ({
        getElectronDaemonFilesContext: () =>
          Promise.resolve({
            authorityId: 'authority-1',
            canonicalDataRoot: options.daemonDataRoot ?? DATA,
          }),
        getElectronDaemonConnections: () => ({
          get: (caller: unknown) => {
            callers.push(caller);
            return options.unreachable
              ? Promise.reject(new Error('core-daemon is unreachable.'))
              : Promise.resolve({ client });
          },
        }),
      }),
    );
    jest.doMock(
      '../electron-daemon-health',
      (): Record<string, unknown> => ({
        getElectronDaemonHealth: () => ({
          isLatched: () => options.latched === true,
        }),
      }),
    );
    jest.doMock(
      '../../lib/paths',
      (): Record<string, unknown> => ({
        getDataDir: (): string => DATA,
        isSameDataRoot: (a: string, b: string): Promise<boolean> =>
          Promise.resolve(a === b),
      }),
    );
    settings = (await import('../../lib/daemon-account-proxy-route'))
      .daemonAccountProxy;
    loaded =
      await import('../../lib/daemon-account-proxy-session-accounts-route');
  });
  if (!loaded || !settings)
    throw new Error('the session accounts route did not load');
  return { settings, route: loaded, calls, callers, store };
}

function createGate(): {
  readonly promise: Promise<void>;
  readonly open: () => void;
} {
  let openFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    openFn = resolve;
  });
  return {
    promise,
    open: () => openFn(),
  };
}

export function registerAccountProxySessionAccountsRouteSuite(): void {
  it.each([false, true])(
    'reconciles an ended reply after a failed pin save (superseded = %s)',
    async (superseded) => {
      await jest.isolateModulesAsync(async () => {
        const pins = await import('../../account-proxy/chat-pins');
        const key = 'session';
        const save = Promise.withResolvers<{ revision: string }>();
        const saving = createGate();
        const failed = createGate();
        let active = true;
        let savingStarted = false;
        let requestedAt = 1;
        let unavailable = false;
        const published: boolean[] = [];
        const unused = (): never => {
          throw new Error('Unexpected proxy call');
        };
        pins.setChatPinsIo({
          daemon: {
            loadPins: () => {
              if (unavailable) return Promise.reject(new Error('Offline'));
              const state: AccountProxyPinState = {
                pins: [],
                direct: [],
                pending: [
                  {
                    key,
                    value: {
                      harness: 'claude',
                      requestedAt,
                      chat: { projectId: 'p', worktreeId: 'w', chatId: 'c' },
                      choice: { kind: 'direct' },
                    },
                  },
                ],
              };
              return Promise.resolve({ revision: 'a'.repeat(64), state });
            },
            savePins: () => {
              if (savingStarted)
                return Promise.resolve({ revision: 'b'.repeat(64) });
              savingStarted = true;
              saving.open();
              return save.promise;
            },
            chatPin: unused,
            setChatPin: unused,
          },
          turnActive: () => active,
          publishNativeSignInChats: (keys) => {
            published.push(keys.has(key));
          },
          log: (message) => {
            if (message.includes('save failed')) failed.open();
          },
          connectionRouting: unused,
          pinSnapshot: unused,
          readStatus: unused,
          credentialModels: unused,
          setCredentialPrefix: unused,
          canResume: unused,
          chatKey: unused,
          nativeSignInBlocker: unused,
        });
        const direct = (): Promise<boolean> =>
          pins.usesNativeClaudeSignIn(key, 'claude');
        expect(await direct()).toBe(false);
        active = false;
        pins.applyEndedReplyChoices();
        await saving.promise;
        active = true;
        expect(await direct()).toBe(true);
        unavailable = true;
        save.reject(new Error('Write failed'));
        await failed.promise;
        await expect(direct()).rejects.toThrow('Offline');
        unavailable = false;
        if (superseded) requestedAt++;
        expect(await direct()).toBe(!superseded);
        expect(published).toEqual([false, true, !superseded]);
      });
    },
  );

  describe('account-proxy:session-accounts route on core-daemon (CAN-9912 L6 row 33)', () => {
    it('sends only connection facts with the private desktop grant and refuses a foreign root (CAN-9913)', async () => {
      const { settings, callers, calls } = await harness({ platform: 'win32' });
      await settings.connect('https://proxy.example.test', true);
      expect(callers[0]).toMatchObject({
        clientInstanceId: 'electron-main:account-proxy',
        grants: ['core.integration.accountProxy.desktop.host'],
      });
      expect(calls[0]).toEqual({
        kind: 'instruction',
        name: 'core.integration.accountProxy.desktop.connect',
        params: { url: 'https://proxy.example.test', hasKey: true },
      });
      const foreign = await harness({ daemonDataRoot: 'different' });
      await expect(foreign.settings.disconnect(false, false)).rejects.toThrow();
      expect(foreign.calls).toHaveLength(0);
    });

    afterEach(() => {
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../electron-daemon-access');
      jest.dontMock('../electron-daemon-health');
      jest.dontMock('../../lib/paths');
    });

    for (const platform of ['darwin', 'linux', 'win32'] as const)
      it(`on ${platform} routes list as the proven peer and enriches labels from lookupAccount`, async () => {
        const store = createAccountProxySessionAttributionStore();
        store.record({
          sessionId: 'p1:w1:c1',
          connectionId: 'conn-1',
          authIndex: 'acct-1',
          label: null,
          provider: null,
          movesChat: true,
        });
        const { route, calls, callers } = await harness({ platform, store });
        expect(
          route.DAEMON_ACCOUNT_PROXY_SESSION_ACCOUNTS_PLATFORMS[platform],
        ).toBe(true);
        expect(route.selectDaemonAccountProxySessionAccounts(platform)).toBe(
          true,
        );
        const accounts = await route.listAccountProxySessionAccountsFromDaemon(
          'p1:w1:c1',
          (authIndex, connectionId) =>
            authIndex === 'acct-1' && connectionId === 'conn-1'
              ? { label: 'Fresh Label', provider: 'claude' }
              : null,
        );
        expect(accounts).toEqual([
          {
            connectionId: 'conn-1',
            authIndex: 'acct-1',
            requests: 1,
            current: true,
            label: 'Fresh Label',
            provider: 'claude',
          },
        ]);
        expect(calls).toEqual([
          {
            kind: 'query',
            name: 'core.integration.accountProxy.sessionAccounts.list',
            params: { sessionId: 'p1:w1:c1' },
          },
        ]);
        expect(callers).toEqual([
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:account-proxy-session-accounts',
            authorityId: 'authority-1',
            interfaceKind: 'desktop',
            grants: ['core.integration.accountProxy.sessionAccounts.host'],
          },
        ]);
      });

    it('replays a session snapshot cleanly when core-daemon restarts with a fresh storeInstanceId', async () => {
      const { route } = await harness();
      let activeStore = createAccountProxySessionAttributionStore();
      const snapshot = {
        version: 2,
        connectionId: 'conn-1',
        lastAuthIndex: 'acct-a',
        accounts: [
          {
            authIndex: 'acct-a',
            requests: 1,
            label: 'Alice',
            provider: 'claude',
          },
          {
            authIndex: 'acct-b',
            requests: 2,
            label: 'Bob',
            provider: 'claude',
          },
        ],
      };

      const sessionRoute = route.createAccountProxySessionAccountsDaemonRoute({
        getSnapshot: (id) => (id === 'p1:w1:c-restart' ? snapshot : null),
        runOnDaemon: (run) =>
          run(
            {
              query: (_name, params) =>
                Promise.resolve(activeStore.list(params.sessionId)),
              instruction: (_name, params) =>
                Promise.resolve(activeStore.record(params)),
            },
            new AbortController().signal,
          ),
      });

      // Record version 1 into the first daemon instance.
      sessionRoute.record({
        sessionId: 'p1:w1:c-restart',
        sessionVersion: 1,
        connectionId: 'conn-1',
        authIndex: 'acct-a',
        label: 'Alice',
        provider: 'claude',
        movesChat: true,
      });
      await sessionRoute.flush();
      expect(activeStore.list('p1:w1:c-restart').accounts).toHaveLength(1);

      // Simulate daemon restart: brand new empty store with new storeInstanceId.
      activeStore = createAccountProxySessionAttributionStore();
      expect(activeStore.list('p1:w1:c-restart').accounts).toEqual([]);

      const listed = await sessionRoute.list('p1:w1:c-restart');
      expect(listed).toEqual([
        {
          connectionId: 'conn-1',
          authIndex: 'acct-b',
          requests: 2,
          current: false,
          label: 'Bob',
          provider: 'claude',
        },
        {
          connectionId: 'conn-1',
          authIndex: 'acct-a',
          requests: 1,
          current: true,
          label: 'Alice',
          provider: 'claude',
        },
      ]);
      // Daemon store now holds the exact replayed state.
      expect(activeStore.list('p1:w1:c-restart').accounts).toEqual(listed);
    });

    it('recovers via snapshot replay when an earlier background record failed while the daemon was down', async () => {
      const { route } = await harness();
      const activeStore = createAccountProxySessionAttributionStore();
      let offline = true;
      const snapshot = {
        version: 1,
        connectionId: 'conn-1',
        lastAuthIndex: 'acct-a',
        accounts: [
          {
            authIndex: 'acct-a',
            requests: 1,
            label: 'Alice',
            provider: 'claude',
          },
        ],
      };

      const sessionRoute = route.createAccountProxySessionAccountsDaemonRoute({
        getSnapshot: (id) => (id === 'p1:w1:c-gap' ? snapshot : null),
        runOnDaemon: (run) => {
          if (offline) return Promise.reject(new Error('daemon unavailable'));
          return run(
            {
              query: (_name, params) =>
                Promise.resolve(activeStore.list(params.sessionId)),
              instruction: (_name, params) =>
                Promise.resolve(activeStore.record(params)),
            },
            new AbortController().signal,
          );
        },
      });

      sessionRoute.record({
        sessionId: 'p1:w1:c-gap',
        sessionVersion: 1,
        connectionId: 'conn-1',
        authIndex: 'acct-a',
        label: 'Alice',
        provider: 'claude',
        movesChat: true,
      });
      await sessionRoute.flush();
      expect(activeStore.list('p1:w1:c-gap').accounts).toEqual([]);

      offline = false;
      const listed = await sessionRoute.list('p1:w1:c-gap');
      expect(listed).toEqual([
        {
          connectionId: 'conn-1',
          authIndex: 'acct-a',
          requests: 1,
          current: true,
          label: 'Alice',
          provider: 'claude',
        },
      ]);
      expect(activeStore.list('p1:w1:c-gap').accounts).toEqual(listed);
    });

    it('serializes a record landing while list replay is in flight without double-counting', async () => {
      const { route } = await harness();
      const activeStore = createAccountProxySessionAttributionStore();
      let offline = true;
      const replayStarted = createGate();
      const replayGate = createGate();

      const arrivedSeqs: number[] = [];
      let replaceCount = 0;

      // Mutable local snapshot mirroring `attribution.ts`.
      let snapshot = {
        version: 1,
        connectionId: 'conn-1',
        lastAuthIndex: 'acct-a',
        accounts: [
          {
            authIndex: 'acct-a',
            requests: 1,
            label: 'Alice',
            provider: 'claude',
          },
        ],
      };

      const sessionRoute = route.createAccountProxySessionAccountsDaemonRoute({
        getSnapshot: (id) => (id === 'p1:w1:c-stream' ? snapshot : null),
        runOnDaemon: (run) => {
          if (offline) return Promise.reject(new Error('daemon unavailable'));
          return run(
            {
              query: (_name, params) =>
                Promise.resolve(activeStore.list(params.sessionId)),
              instruction: async (_name, params) => {
                if (params.replaceAccounts !== undefined) {
                  replaceCount += 1;
                  replayStarted.open();
                  await replayGate.promise;
                }
                if (params.seq !== undefined) arrivedSeqs.push(params.seq);
                return activeStore.record(params);
              },
            },
            new AbortController().signal,
          );
        },
      });

      // Version 1 fails while daemon is offline -> session is gapped.
      sessionRoute.record({
        sessionId: 'p1:w1:c-stream',
        sessionVersion: 1,
        connectionId: 'conn-1',
        authIndex: 'acct-a',
        label: 'Alice',
        provider: 'claude',
        movesChat: true,
      });
      await sessionRoute.flush();

      // Daemon comes back; list starts replaying v1 and pauses mid-replay.
      offline = false;
      const listPromise = sessionRoute.list('p1:w1:c-stream');
      await replayStarted.promise;

      // While replay(v1) is still in flight, v2 lands from streaming proxy.
      snapshot = {
        version: 2,
        connectionId: 'conn-1',
        lastAuthIndex: 'acct-a',
        accounts: [
          {
            authIndex: 'acct-a',
            requests: 2,
            label: 'Alice',
            provider: 'claude',
          },
        ],
      };
      sessionRoute.record({
        sessionId: 'p1:w1:c-stream',
        sessionVersion: 2,
        connectionId: 'conn-1',
        authIndex: 'acct-a',
        label: 'Alice',
        provider: 'claude',
        movesChat: true,
      });

      // Release replay(v1); v2 must drain strictly after replay, yielding exact count 2.
      replayGate.open();
      const listed = await listPromise;
      await sessionRoute.flush();

      expect(replaceCount).toBe(1);
      expect(listed).toEqual([
        {
          connectionId: 'conn-1',
          authIndex: 'acct-a',
          requests: 2,
          current: true,
          label: 'Alice',
          provider: 'claude',
        },
      ]);
      expect(activeStore.list('p1:w1:c-stream').accounts).toEqual(listed);

      // A subsequent v3 record advances cleanly to exact count 3 (no stuck inflation).
      snapshot = {
        version: 3,
        connectionId: 'conn-1',
        lastAuthIndex: 'acct-a',
        accounts: [
          {
            authIndex: 'acct-a',
            requests: 3,
            label: 'Alice',
            provider: 'claude',
          },
        ],
      };
      sessionRoute.record({
        sessionId: 'p1:w1:c-stream',
        sessionVersion: 3,
        connectionId: 'conn-1',
        authIndex: 'acct-a',
        label: 'Alice',
        provider: 'claude',
        movesChat: true,
      });
      await sessionRoute.flush();
      expect(activeStore.list('p1:w1:c-stream').accounts[0]?.requests).toBe(3);
      expect(arrivedSeqs).toEqual([...arrivedSeqs].sort((a, b) => a - b));
    });

    it('single-flights two concurrent list calls on a gapped session with exact counts', async () => {
      const { route } = await harness();
      const activeStore = createAccountProxySessionAttributionStore();
      let offline = true;
      const replayStarted = createGate();
      const replayGate = createGate();
      let replaceCount = 0;

      const snapshot = {
        version: 3,
        connectionId: 'conn-1',
        lastAuthIndex: 'acct-b',
        accounts: [
          {
            authIndex: 'acct-a',
            requests: 2,
            label: 'Alice',
            provider: 'claude',
          },
          {
            authIndex: 'acct-b',
            requests: 1,
            label: 'Bob',
            provider: 'claude',
          },
        ],
      };

      const sessionRoute = route.createAccountProxySessionAccountsDaemonRoute({
        getSnapshot: (id) => (id === 'p1:w1:c-concurrent' ? snapshot : null),
        runOnDaemon: (run) => {
          if (offline) return Promise.reject(new Error('daemon unavailable'));
          return run(
            {
              query: (_name, params) =>
                Promise.resolve(activeStore.list(params.sessionId)),
              instruction: async (_name, params) => {
                if (params.replaceAccounts !== undefined) {
                  replaceCount += 1;
                  replayStarted.open();
                  await replayGate.promise;
                }
                return activeStore.record(params);
              },
            },
            new AbortController().signal,
          );
        },
      });

      sessionRoute.record({
        sessionId: 'p1:w1:c-concurrent',
        sessionVersion: 1,
        connectionId: 'conn-1',
        authIndex: 'acct-a',
        label: 'Alice',
        provider: 'claude',
        movesChat: true,
      });
      await sessionRoute.flush();

      offline = false;
      const first = sessionRoute.list('p1:w1:c-concurrent');
      await replayStarted.promise;
      const second = sessionRoute.list('p1:w1:c-concurrent');

      replayGate.open();
      const [firstAccounts, secondAccounts] = await Promise.all([
        first,
        second,
      ]);

      const expected = [
        {
          connectionId: 'conn-1',
          authIndex: 'acct-a',
          requests: 2,
          current: false,
          label: 'Alice',
          provider: 'claude',
        },
        {
          connectionId: 'conn-1',
          authIndex: 'acct-b',
          requests: 1,
          current: true,
          label: 'Bob',
          provider: 'claude',
        },
      ];
      expect(replaceCount).toBe(1);
      expect(firstAccounts).toEqual(expected);
      expect(secondAccounts).toEqual(expected);
      expect(activeStore.list('p1:w1:c-concurrent').accounts).toEqual(expected);
    });

    it('preserves monotonic seq arrival order and treats recorded=false on a non-ephemeral session as a gap', async () => {
      const { route } = await harness();
      const activeStore = createAccountProxySessionAttributionStore();
      const arrivedSeqs: number[] = [];
      let callIndex = 0;
      let forceDropNextRecord = false;

      const snapshot = {
        version: 3,
        connectionId: 'conn-1',
        lastAuthIndex: 'acct-a',
        accounts: [
          {
            authIndex: 'acct-a',
            requests: 3,
            label: 'Alice',
            provider: 'claude',
          },
        ],
      };

      const sessionRoute = route.createAccountProxySessionAccountsDaemonRoute({
        getSnapshot: (id) => (id === 'p1:w1:c-seq' ? snapshot : null),
        runOnDaemon: async (run) => {
          // Give the first call a longer pre-send delay (like slow
          // getElectronDaemonFilesContext / isSameDataRoot) than the second.
          const currentCall = (callIndex += 1);
          if (currentCall === 1) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          return run(
            {
              query: (_name, params) =>
                Promise.resolve(activeStore.list(params.sessionId)),
              instruction: (_name, params) => {
                if (params.seq !== undefined) arrivedSeqs.push(params.seq);
                if (
                  forceDropNextRecord &&
                  params.replaceAccounts === undefined
                ) {
                  forceDropNextRecord = false;
                  return Promise.resolve({
                    storeInstanceId: activeStore.storeInstanceId,
                    recorded: false,
                    accounts: activeStore.list(params.sessionId).accounts,
                  });
                }
                return Promise.resolve(activeStore.record(params));
              },
            },
            new AbortController().signal,
          );
        },
      });

      // Back-to-back records must arrive strictly in monotonic seq order.
      sessionRoute.record({
        sessionId: 'p1:w1:c-seq',
        sessionVersion: 1,
        connectionId: 'conn-1',
        authIndex: 'acct-a',
        label: 'Alice',
        provider: 'claude',
        movesChat: true,
      });
      sessionRoute.record({
        sessionId: 'p1:w1:c-seq',
        sessionVersion: 2,
        connectionId: 'conn-1',
        authIndex: 'acct-a',
        label: 'Alice',
        provider: 'claude',
        movesChat: true,
      });
      await sessionRoute.flush();

      expect(arrivedSeqs).toEqual([1, 2]);
      expect(activeStore.list('p1:w1:c-seq').accounts[0]?.requests).toBe(2);

      // Simulate daemon replying recorded=false for v3 -> must mark gap and
      // replay exact count 3 on next list instead of losing v3 forever.
      forceDropNextRecord = true;
      sessionRoute.record({
        sessionId: 'p1:w1:c-seq',
        sessionVersion: 3,
        connectionId: 'conn-1',
        authIndex: 'acct-a',
        label: 'Alice',
        provider: 'claude',
        movesChat: true,
      });
      await sessionRoute.flush();
      expect(activeStore.list('p1:w1:c-seq').accounts[0]?.requests).toBe(2);

      const listed = await sessionRoute.list('p1:w1:c-seq');
      expect(listed).toEqual([
        {
          connectionId: 'conn-1',
          authIndex: 'acct-a',
          requests: 3,
          current: true,
          label: 'Alice',
          provider: 'claude',
        },
      ]);
      expect(activeStore.list('p1:w1:c-seq').accounts).toEqual(listed);
    });

    it('rejects with no daemon call while the daemon is latched unhealthy', async () => {
      const { route, calls, callers } = await harness({ latched: true });
      await expect(
        route.listAccountProxySessionAccountsFromDaemon('p1:w1:c1'),
      ).rejects.toThrow('not routed to core-daemon');
      expect(calls).toEqual([]);
      expect(callers).toEqual([]);
    });

    it('rejects when the daemon is unreachable, with no in-process fallback', async () => {
      const { route, calls } = await harness({ unreachable: true });
      await expect(
        route.listAccountProxySessionAccountsFromDaemon('p1:w1:c1'),
      ).rejects.toThrow('unreachable');
      expect(calls).toEqual([]);
    });

    it('refuses a daemon serving another data root before connecting', async () => {
      const { route, calls, callers } = await harness({
        daemonDataRoot: '/elsewhere',
      });
      await expect(
        route.listAccountProxySessionAccountsFromDaemon('p1:w1:c1'),
      ).rejects.toThrow('another data root');
      expect(callers).toEqual([]);
      expect(calls).toEqual([]);
    });
  });
}
