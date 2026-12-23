import type {
  InstalledItemHostCallback,
  InstalledItemHostRequest,
  InstalledItemHostResponse,
} from '@canopy/protocol/canopy-core';
import type * as UninstallRouteModule from '../../lib/daemon-installed-item-uninstall-route';
import type * as PluginMutationQueueModule from '../../plugins/plugin-mutation-queue';
import type * as HostHandlersModule from '../../installed-items/installed-item-host-handlers';
import type * as HarnessRuntimeModule from '../../plugins/harness-install-runtime';

/*
 * CAN-9911 L5: main's side of the installed-item uninstall on core-daemon.
 * The route sends every uninstall to the daemon with its caller, opens the
 * host channel on the same session and never runs one in process. Host
 * requests run inside the plugin change slot the daemon holds, never taking
 * it again, and each effect calls main's existing function once.
 */

const SOURCE = {
  device: '1',
  inode: '2',
  birth: '3',
  modified: '4',
  size: '5',
};

interface FakeClient {
  readonly sent: { name: string; params: Record<string, unknown> }[];
  readonly frames: ((frame: { kind: string; item?: unknown }) => void)[];
  readonly client: Record<string, unknown>;
}

function fakeClient(
  answer: (name: string, params: Record<string, unknown>) => unknown,
): FakeClient {
  const sent: FakeClient['sent'] = [];
  const frames: FakeClient['frames'] = [];
  const signal = new AbortController().signal;
  return {
    sent,
    frames,
    client: {
      signal,
      identity: { instance: 'current' },
      manifest: { has: (): boolean => true },
      openStream: (): Promise<unknown> =>
        Promise.resolve({
          onFrame: (listener: (frame: { kind: string }) => void) => {
            frames.push(listener);
            return () => undefined;
          },
          close: () => undefined,
        }),
      instruction: (
        name: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        sent.push({ name, params });
        return Promise.resolve(answer(name, params));
      },
    },
  };
}

/** The route with its daemon session mocked; nothing else of main loads. */
let currentAdmit: jest.Mock = jest.fn();
let currentSettle: jest.Mock = jest.fn();
let currentRespond: jest.Mock = jest.fn();

// Lazy host imports cache these mock modules in the file's main registry.
const uninstallAdmissionMock = (): unknown => ({
  installedItemMutationAdmission: (...args: unknown[]): unknown =>
    currentAdmit(...args),
  unscopedInstalledItemMutationAdmission: (...args: unknown[]): unknown =>
    currentAdmit(...args),
});
const uninstallServiceMock = (): unknown => ({
  installedItemService: {
    settleUninstall: (...args: unknown[]): unknown => currentSettle(...args),
  },
});
const uninstallHostHandlersMock = (): unknown => ({
  respondToInstalledItemHostRequest: (...args: unknown[]): unknown =>
    currentRespond(...args),
});
const mcpConfigRemovalMock = (): unknown => ({
  removalChangedNothing: (error: { changedNothing?: boolean }): boolean =>
    error.changedNothing === true,
});

async function loadRoute(options: {
  client?: FakeClient;
  latched?: boolean;
  settle?: jest.Mock;
  respond?: jest.Mock;
  /** Main's own admission of a window call (C1); refuses when it throws. */
  admit?: jest.Mock;
}): Promise<typeof UninstallRouteModule> {
  const admit =
    options.admit ??
    jest.fn(() =>
      Promise.resolve({ validateCurrent: () => Promise.resolve() }),
    );
  // The route imports admission lazily, after this load's isolated registry
  // is gone, so the outer registry keeps the first factory's module: it
  // delegates to this load's mock.
  currentAdmit = admit;
  jest.doMock(
    '../../installed-items/installed-item-admission',
    uninstallAdmissionMock,
  );
  jest.doMock('../../lib/workspace-context-service', () => ({
    getWorkspaceScopingContext: (): undefined => undefined,
    getWorkspaceContextService: (): unknown => ({
      accountId: (): string => 'account-1',
    }),
  }));
  jest.doMock('../electron-daemon-access', () => ({
    getElectronDaemonConnections: (): unknown => ({
      get: (): Promise<unknown> =>
        options.client
          ? Promise.resolve({
              client: options.client.client,
              signal: new AbortController().signal,
            })
          : Promise.reject(
              Object.assign(new Error('socket closed'), {
                code: 'ECONNREFUSED',
              }),
            ),
    }),
    getElectronDaemonFilesContext: (): Promise<unknown> =>
      Promise.resolve({
        authorityId: 'local',
        canonicalDataRoot: '/data',
      }),
    isAdmittedAnotherBuildDaemon: (): boolean => false,
  }));
  jest.doMock('../electron-daemon-health', () => ({
    getElectronDaemonHealth: (): unknown => ({
      isLatched: (): boolean => options.latched === true,
    }),
  }));
  jest.doMock('../electron-daemon-connection', () => ({
    daemonUnreachableReason: (error: unknown): string | null =>
      (error as { code?: string })?.code === 'ECONNREFUSED'
        ? 'host_unavailable'
        : null,
  }));
  jest.doMock('../../lib/paths', () => ({
    getDataDir: (): string => '/data',
    isSameDataRoot: (a: string, b: string): Promise<boolean> =>
      Promise.resolve(a === b),
  }));
  jest.doMock('@canopy/core-platform', () => ({
    hostPlatformOperatingSystem: (): string => 'win32',
  }));
  // Lazily imported too: each delegates to this load's mock.
  currentSettle =
    options.settle ?? jest.fn(() => Promise.resolve({ success: true }));
  currentRespond =
    options.respond ??
    jest.fn(() => Promise.resolve({ ok: true, valueJson: 'null' }));
  jest.doMock(
    '../../installed-items/installed-item-service',
    uninstallServiceMock,
  );
  jest.doMock(
    '../../installed-items/installed-item-host-handlers',
    uninstallHostHandlersMock,
  );
  let route!: typeof UninstallRouteModule;
  await jest.isolateModulesAsync(async () => {
    route = await import('../../lib/daemon-installed-item-uninstall-route');
  });
  return route;
}

const MOCKED = [
  '../electron-daemon-access',
  '../electron-daemon-health',
  '../electron-daemon-connection',
  '../../lib/paths',
  '@canopy/core-platform',
  '../../installed-items/installed-item-service',
  '../../installed-items/installed-item-host-handlers',
  '../../lib/daemon-plugin-mutation-route',
  '../../ipc/mcp-servers',
  '../../mcp/config-removal-service',
  '../../installed-items/installed-item-admission',
  '../../lib/workspace-context-service',
  '../../lib/daemon-installed-item-uninstall-route',
  '../../plugins/plugin-mutation-queue',
];

export function registerInstalledItemUninstallRouteSuite(
  forgetDoMock: (modulePath: string) => void,
): void {
  describe('installed-item uninstall route to core-daemon (CAN-9911 L5)', () => {
    afterEach(() => {
      for (const name of MOCKED) forgetDoMock(name);
    });
    afterAll(() => {
      currentAdmit = jest.fn();
      currentSettle = jest.fn();
      currentRespond = jest.fn();
    });

    it('sends a window uninstall to the daemon with its caller, answering host requests on that session', async () => {
      const committed = {
        kind: 'committed',
        removed: [{ kind: 'collection', collectionId: 'abc' }],
        errors: [],
        target: { kind: 'collection', collectionId: 'abc' },
      };
      const client = fakeClient((name) =>
        name === 'core.catalog.installedItems.uninstall'
          ? committed
          : { outcome: 'applied' },
      );
      const settle = jest.fn(() => Promise.resolve({ success: true }));
      const respond = jest.fn(
        (): Promise<InstalledItemHostResponse> =>
          Promise.resolve({
            ok: true,
            valueJson: 'null',
          }),
      );
      const route = await loadRoute({ client, settle, respond });
      await route.uninstallInstalledItemOnDaemon({
        request: { target: { kind: 'collection', collectionId: 'abc' } },
        initiator: 'window',
      });
      expect(client.sent[0]).toMatchObject({
        name: 'core.catalog.installedItems.uninstall',
        params: {
          request: { target: { kind: 'collection', collectionId: 'abc' } },
          initiator: 'window',
        },
      });
      // Settled under main's own admission of the call (C1).
      expect(settle).toHaveBeenCalledWith(
        committed,
        expect.objectContaining({ requestedScope: null }),
      );
      // A host request on the stream is answered on the same session.
      const request: InstalledItemHostRequest = {
        requestId: '00000000-0000-4000-8000-000000000001',
        initiator: 'window',
        request: {
          kind: 'inventoryRead',
          read: { mode: 'installConflict', pluginName: 'lint' },
        },
      };
      client.frames[0]?.({ kind: 'item', item: request });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(respond).toHaveBeenCalledWith(request, expect.any(Function));
      expect(client.sent.at(-1)).toMatchObject({
        name: 'core.catalog.installedItems.hostRequest.respond',
        params: { requestId: request.requestId, response: { ok: true } },
      });
    });

    it('R4+I2: an outage refuses as an incomplete uninstall for a window and Remote Control alike, never a rejection a caller could fall back on, with nothing run in process', async () => {
      const target = { kind: 'mcp-server', serverId: 'abc' } as const;
      const refused = (message: string): unknown => ({
        success: false,
        removed: [],
        errors: [
          { target, code: 'uninstall_incomplete', message, retryable: true },
        ],
        snapshot: { items: [] },
      });
      for (const initiator of ['window', 'remote_control'] as const) {
        const settle = jest.fn();
        const route = await loadRoute({ settle });
        await expect(
          route.uninstallInstalledItemOnDaemon({
            request: { target },
            initiator,
          }),
        ).resolves.toEqual(
          refused(route.INSTALLED_ITEM_UNINSTALL_UNAVAILABLE_MESSAGE),
        );
        expect(settle).not.toHaveBeenCalled();
        for (const name of MOCKED) jest.dontMock(name);
      }
      const latched = await loadRoute({ latched: true });
      await expect(
        latched.uninstallInstalledItemOnDaemon({
          request: { target },
          initiator: 'window',
        }),
      ).resolves.toEqual(
        refused(latched.INSTALLED_ITEM_UNINSTALL_UNAVAILABLE_MESSAGE),
      );
      for (const name of MOCKED) jest.dontMock(name);
      // Sent, then the reply lost: it can't say nothing changed.
      const lost = fakeClient((name) => {
        if (name !== 'core.catalog.installedItems.uninstall')
          return { outcome: 'applied' };
        throw Object.assign(new Error('socket closed'), {
          code: 'ECONNREFUSED',
        });
      });
      const route = await loadRoute({ client: lost });
      await expect(
        route.uninstallInstalledItemOnDaemon({
          request: { target },
          initiator: 'window',
        }),
      ).resolves.toEqual(
        refused(route.INSTALLED_ITEM_UNINSTALL_UNCERTAIN_MESSAGE),
      );
    });

    it('G: finishes a forced removal on the daemon only after its admission still holds', async () => {
      const client = fakeClient(() => ({
        kind: 'committed',
        removed: [],
        errors: [],
        target: { kind: 'mcp-server', serverId: 'abc' },
      }));
      const route = await loadRoute({ client });
      await expect(
        route.finishDeviceMcpRemovalOnDaemon('abc', 'rid', undefined, {
          validateCurrent: () => Promise.reject(new Error('scope changed')),
        }),
      ).rejects.toThrow('scope changed');
      expect(client.sent).toEqual([]);
      await route.finishDeviceMcpRemovalOnDaemon('abc', 'rid', undefined, {
        validateCurrent: () => Promise.resolve(),
      });
      expect(client.sent[0]).toMatchObject({
        name: 'core.catalog.installedItems.finishDeviceMcpRemoval',
        params: {
          serverId: 'abc',
          recoveryId: 'rid',
          admission: expect.objectContaining({
            scope: null,
            recheck: true,
          }) as unknown,
          initiator: 'main',
        },
      });
    });

    it('lock helper: a host handler inside the daemon-held slot never takes the slot again', async () => {
      const takeSlot = jest.fn(() => new Promise<never>(() => undefined));
      jest.doMock('../../lib/daemon-plugin-mutation-route', () => ({
        runDaemonPluginMutation: takeSlot,
      }));
      let queue!: typeof PluginMutationQueueModule;
      await jest.isolateModulesAsync(async () => {
        queue = await import('../../plugins/plugin-mutation-queue');
      });
      // Outside it, a plugin change waits for the daemon's slot...
      void queue.runSerializedPluginMutation(() => Promise.resolve('queued'));
      expect(takeSlot).toHaveBeenCalledTimes(1);
      // ...inside it, nested changes run inline and settle.
      const settled: string[] = [];
      await expect(
        queue.runInDaemonHeldPluginMutation(async () => {
          queue.afterPluginMutationSettled(() => settled.push('after'));
          return queue.runSerializedPluginMutation(async () =>
            queue.runSerializedPluginMutation(() => Promise.resolve('inline')),
          );
        }),
      ).resolves.toBe('inline');
      expect(takeSlot).toHaveBeenCalledTimes(1);
      expect(settled).toEqual(['after']);
    });

    it('D: one host request runs take, delete and restore in ONE call under the server lease; the callback lands inside it', async () => {
      const events: string[] = [];
      let leaseHeld = false;
      const uninstall = jest.fn(
        async (
          _serverId: string,
          options: {
            recordRecovery?: (source: unknown) => Promise<void>;
          },
        ): Promise<never> => {
          leaseHeld = true;
          try {
            events.push('take');
            await options.recordRecovery?.(SOURCE);
            events.push('delete:changed-nothing');
            events.push('restore');
            throw Object.assign(new Error('state changed'), {
              changedNothing: true,
            });
          } finally {
            leaseHeld = false;
          }
        },
      );
      jest.doMock('../../ipc/mcp-servers', () => ({
        uninstallInstalledDeviceMcpServer: uninstall,
      }));
      jest.doMock('../../mcp/config-removal-service', mcpConfigRemovalMock);
      jest.doMock('../../installed-items/installed-item-admission', () => ({
        installedItemDeleteScope: (): unknown => ({
          accountId: 'a',
          revision: 3,
          context: null,
        }),
      }));
      let handlers!: typeof HostHandlersModule;
      await jest.isolateModulesAsync(async () => {
        handlers =
          await import('../../installed-items/installed-item-host-handlers');
      });
      const callbacks: {
        callback: InstalledItemHostCallback;
        leased: boolean;
      }[] = [];
      const response = await handlers.respondToInstalledItemHostRequest(
        {
          requestId: '00000000-0000-4000-8000-000000000002',
          initiator: 'window',
          request: {
            kind: 'deviceMcpUninstall',
            serverId: 'abc',
            recordRecovery: true,
            fence: {
              admissionId: '00000000-0000-4000-8000-000000000009',
              scope: null,
            },
          },
        },
        (callback): Promise<void> => {
          callbacks.push({ callback, leased: leaseHeld });
          return Promise.resolve();
        },
      );
      expect(uninstall).toHaveBeenCalledTimes(1);
      // Daemon-only for every caller (CAN-10242 W2b): no caller kind crosses.
      expect(uninstall.mock.calls[0]?.[1]).not.toHaveProperty('windowCall');
      expect(callbacks).toEqual([
        { callback: { kind: 'recordRecovery', source: SOURCE }, leased: true },
      ]);
      expect(events).toEqual(['take', 'delete:changed-nothing', 'restore']);
      expect(response).toEqual({
        ok: false,
        failure: expect.objectContaining({ changedNothing: true }) as unknown,
      });
      // No token or credential text crosses: only the fixed facts.
      expect(
        Object.keys((response as { failure: object }).failure).sort(),
      ).toEqual(['changedNothing', 'message', 'name']);
    });

    it('C1: main checks the caller’s expectations on its own counters and refuses a stale one before anything is sent', async () => {
      const client = fakeClient(() => ({ outcome: 'applied' }));
      const admit = jest.fn(() =>
        Promise.reject(
          new Error(
            'The signed-in account changed during the status operation.',
          ),
        ),
      );
      const route = await loadRoute({ client, admit });
      await expect(
        route.uninstallInstalledItemOnDaemon({
          request: {
            target: { kind: 'collection', collectionId: 'abc' },
            expectedAccountEpoch: 0,
          },
          initiator: 'window',
        }),
      ).rejects.toThrow('The signed-in account changed');
      expect(admit).toHaveBeenCalledWith(undefined, 0);
      expect(client.sent).toEqual([]);
    });

    it('C1: sends main’s admission bound by account and scope, never main’s counters, and re-runs it for every effect and the settlement', async () => {
      let validations = 0;
      const admit = jest.fn(() =>
        Promise.resolve({
          validateCurrent: (): Promise<void> => {
            validations += 1;
            return Promise.resolve();
          },
        }),
      );
      const settle = jest.fn(() => Promise.resolve({ success: true }));
      const client = fakeClient((name, params) => {
        if (name !== 'core.catalog.installedItems.uninstall')
          return { outcome: 'applied' };
        const admission = params.admission as { admissionId: string };
        // A host effect's fence re-runs main's admission while the call runs.
        return route.runRegisteredAdmission(admission.admissionId).then(() => ({
          kind: 'committed',
          removed: [],
          errors: [],
          target: { kind: 'collection', collectionId: 'abc' },
        }));
      });
      const route = await loadRoute({ client, admit, settle });
      for (const expected of [
        { expectedWorkspaceRevision: 4, expectedAccountEpoch: 0 },
        {},
      ]) {
        validations = 0;
        client.sent.length = 0;
        await route.uninstallInstalledItemOnDaemon({
          request: {
            target: { kind: 'collection', collectionId: 'abc' },
            ...expected,
          },
          initiator: 'window',
        });
        const sent = client.sent[0]?.params ?? {};
        expect(sent.request).toEqual({
          target: { kind: 'collection', collectionId: 'abc' },
        });
        expect(sent.admission).toMatchObject({
          accountId: 'account-1',
          scope: null,
          strictRevision: 'expectedWorkspaceRevision' in expected,
          recheck: false,
        });
        expect(validations).toBe(1);
      }
      // Settlement runs under main's admission, not the daemon's.
      expect(settle).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ requestedScope: null }),
      );
    });

    it('R2: an agent uninstall registers its admission for the call only; an unknown id refuses', async () => {
      const checks: string[] = [];
      const client = fakeClient((name, params) => {
        if (name !== 'core.catalog.installedItems.uninstall')
          return { outcome: 'applied' };
        expect(params).toMatchObject({ initiator: 'agent' });
        const admission = params.admission as { admissionId: string };
        return route.runRegisteredAdmission(admission.admissionId).then(() => ({
          kind: 'committed',
          removed: [],
          errors: [],
          target: { kind: 'collection', collectionId: 'abc' },
        }));
      });
      const route = await loadRoute({ client });
      await route.uninstallInstalledItemOnDaemon({
        request: { target: { kind: 'collection', collectionId: 'abc' } },
        initiator: 'agent',
        agentAdmission: {
          validateCurrent: (): Promise<void> => {
            checks.push('agent');
            return Promise.resolve();
          },
        },
      });
      expect(checks).toEqual(['agent']);
      const sentAdmission = client.sent[0]?.params.admission as
        | { admissionId: string }
        | undefined;
      const id = sentAdmission?.admissionId ?? '';
      expect(client.sent[0]?.params.admission).toMatchObject({
        recheck: true,
      });
      expect(route.admissionRegistered(id)).toBe(false);
      await expect(route.runRegisteredAdmission(id)).rejects.toThrow(
        'No installed-item uninstall is waiting',
      );
    });

    it('R3: an Add rollback uninstalls its copies only after letting the slot go, never inside it', async () => {
      let slotHeld = false;
      const order: string[] = [];
      jest.doMock('../../lib/daemon-plugin-mutation-route', () => ({
        runDaemonPluginMutation: async (
          operation: () => Promise<unknown>,
        ): Promise<unknown> => {
          slotHeld = true;
          order.push('slot:acquired');
          try {
            return await operation();
          } finally {
            slotHeld = false;
            order.push('slot:released');
          }
        },
      }));
      const uninstall = jest.fn(() => {
        order.push(`uninstall:slotHeld=${slotHeld}`);
        return Promise.resolve({ success: true });
      });
      jest.doMock('../../lib/daemon-installed-item-uninstall-route', () => ({
        uninstallInstalledItemOnDaemon: uninstall,
      }));
      let harness!: typeof HarnessRuntimeModule;
      await jest.isolateModulesAsync(async () => {
        harness = await import('../../plugins/harness-install-runtime');
      });
      harness.uninstallItemCompanions(
        [
          {
            item: {
              kind: 'plugin',
              marketplaceId: 'store',
              pluginName: 'copy',
            },
            harnesses: ['codex'],
          },
        ],
        harness.snapshotCompanionOwnership(),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(order).toEqual([
        'slot:acquired',
        'slot:released',
        'uninstall:slotHeld=false',
      ]);
      expect(uninstall).toHaveBeenCalledWith(
        expect.objectContaining({
          initiator: 'main',
          rollbackSnapshotId: expect.any(String) as unknown,
        }),
      );
    });
  });
}
