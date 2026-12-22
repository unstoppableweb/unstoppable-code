import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS,
  LOCAL_MODEL_GATEWAY_READ,
} from '@canopy/protocol/canopy-core';
import type * as DaemonConnection from '../canopy-runtime/electron-daemon-connection';
import * as localModelGatewayStore from '../lib/local-model-gateway-store';
import { getLocalModelGatewayStorePath } from '../lib/paths';
import { DESKTOP_IPC_CALLER } from './helpers/credential-validate-harness';
import type { ModelGatewayHarness } from './helpers/model-gateway-credential-harness';

// Replace the socket only. Device IPC still exercises the peer route, daemon
// handlers, wire schemas, and the same atomic record as the legacy writer.
const mockDeviceRun = jest.fn(
  async (operation: string, send: (client: unknown) => Promise<unknown>) =>
    send({
      query: async (
        name: keyof typeof CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS,
        params: unknown,
      ) => {
        expect(name).toBe(operation);
        const { createDaemonModelGatewayDeviceUseModule } =
          await import('../../../../core-daemon/src/model-gateway-device-use');
        const mod = createDaemonModelGatewayDeviceUseModule({
          dataRoot: dirname(getLocalModelGatewayStorePath()),
          secureDataRoot: dirname(getLocalModelGatewayStorePath()),
        });
        const definition =
          CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS[name];
        expect(definition.requiredGrants).toEqual([LOCAL_MODEL_GATEWAY_READ]);
        const handler = mod.handlers.queries[name];
        if (!handler) throw new Error('Missing device gateway handler');
        const value = await handler(definition.params.parse(params), {
          caller: { ...DESKTOP_IPC_CALLER, grants: [LOCAL_MODEL_GATEWAY_READ] },
          signal: new AbortController().signal,
          metadata: {},
          requestId: 'gateway-read',
        });
        return definition.result.parse(value);
      },
    }),
);

jest.mock('../canopy-runtime/electron-daemon-connection', () => {
  const actual = jest.requireActual<typeof DaemonConnection>(
    '../canopy-runtime/electron-daemon-connection',
  );
  return {
    ...actual,
    createElectronDaemonRouteSessions: (
      options: Parameters<typeof actual.createElectronDaemonRouteSessions>[0],
    ):
      | ReturnType<typeof actual.createElectronDaemonRouteSessions>
      | { run: typeof mockDeviceRun } =>
      options.clientInstanceId === 'electron-main:local-model-gateway'
        ? { run: mockDeviceRun }
        : actual.createElectronDaemonRouteSessions(options),
  };
});

const SECRET = 'gw_live_secret_0123456789';

const event = {
  sender: { isDestroyed: (): boolean => false, send: (): void => undefined },
} as unknown as IpcMainInvokeEvent;
// The IPC wrapper's rejection: the text a renderer reads.
function rejectionText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const parsed: unknown = JSON.parse(message);
    const legacy: unknown =
      typeof parsed === 'object' && parsed !== null
        ? Reflect.get(parsed, 'legacy')
        : undefined;
    return typeof legacy === 'string' ? legacy : message;
  } catch {
    return message;
  }
}

export function registerLocalModelGatewayGoldenSuite(
  getHarness: () => ModelGatewayHarness,
): void {
  describe('device gateway projections on the daemon', () => {
    let harness: ModelGatewayHarness;
    const handlers = new Map<string, (event: IpcMainInvokeEvent) => unknown>();
    beforeAll(() => {
      harness = getHarness();
      // The parent golden registers the actual IPC wrappers once for both suites.
      for (const [channel, handler] of jest.mocked(ipcMain).handle.mock.calls) {
        handlers.set(channel, handler);
      }
    });
    afterAll(async () => {
      await harness.useTarget('device');
      await rm(getLocalModelGatewayStorePath(), { force: true });
      localModelGatewayStore.resetLocalModelGatewayStoreForTests();
    });

    it('uses the saved revision, keeps the key private, and refuses an outage even with a warm main cache', async () => {
      await harness.useTarget('device');
      await harness.enableDeviceGatewaySettings();
      const read = handlers.get(IPC_CHANNELS.localModelGatewayRead);
      if (!read) throw new Error('Missing gateway read');
      const gateway = await localModelGatewayStore.readLocalModelGateway();
      if (!gateway?.baseUrl) throw new Error('Missing device endpoint');
      await localModelGatewayStore.saveLocalModelGatewayCredential({
        apiKey: SECRET,
        baseUrlAtSave: gateway.baseUrl,
      });
      const snapshot = await read(event);
      expect(mockDeviceRun).toHaveBeenLastCalledWith(
        'core.config.localModelGateway.get',
        expect.any(Function),
      );
      expect(snapshot).toEqual({
        organizationId: gateway?.organizationId,
        gateway,
        gatewayKind: await localModelGatewayStore.readLocalModelGatewayKind(),
      });
      expect(JSON.stringify(snapshot)).not.toContain(SECRET);
      mockDeviceRun.mockRejectedValueOnce(new Error(SECRET));
      const rejected = await Promise.resolve(read(event)).then(
        () => null,
        rejectionText,
      );
      expect(rejected).toEqual(expect.any(String));
      expect(rejected).not.toContain(SECRET);
      const restore = await harness.breakDeviceStore();
      try {
        await expect(Promise.resolve(read(event))).rejects.toThrow();
        const path = getLocalModelGatewayStorePath();
        await rm(path, { recursive: true });
        const empty = await read(event);
        expect(empty).toEqual({
          organizationId:
            await localModelGatewayStore.getLocalModelGatewayOrganizationId(),
          gateway: null,
          gatewayKind: null,
        });
        // A damaged record must never look like an unconfigured device.
        await writeFile(path, SECRET);
        const failure = await Promise.resolve(read(event)).then(
          () => null,
          rejectionText,
        );
        expect(failure).toEqual(expect.any(String));
        expect(failure).not.toContain(SECRET);
        expect(await readFile(path, 'utf8')).toBe(SECRET);
      } finally {
        await restore();
      }
    });

    it('discards a hosted conflict if the sign-in changes while the settings bridge is reading', async () => {
      await harness.useTarget('device');
      await harness.enableDeviceGatewaySettings();
      const local = await localModelGatewayStore.readLocalModelGateway();
      const organizationId = await harness.useTarget('personal');
      const { getAccountOrganizationSettingsService } =
        await import('../services/account-organization-settings-host');
      const response = {
        ok: true,
        result: {
          gateway: {
            ...local,
            organizationId,
            baseUrl: 'https://other.example.test',
            revision: 'account-revision',
          },
        },
      } as const;
      const choice = handlers.get(
        IPC_CHANNELS.localModelGatewayMigrationChoiceRead,
      );
      if (!choice) throw new Error('Missing migration choice read');
      const read = jest
        .spyOn(getAccountOrganizationSettingsService(), 'read')
        .mockResolvedValue(response);
      try {
        expect(await choice(event)).toEqual({
          ok: true,
          value: {
            deviceBaseUrl: local?.baseUrl,
            deviceDisplayName: local?.displayName,
            accountBaseUrl: response.result.gateway.baseUrl,
            accountDisplayName: local?.displayName,
            accountRevision: response.result.gateway.revision,
          },
        });
        read.mockImplementationOnce(async () => {
          await harness.useTarget('device');
          await harness.useTarget('personal');
          return response;
        });
        expect(await choice(event)).toEqual({ ok: true, value: null });
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        read.mockRestore();
      }
    });

    it('checks both endpoints and the account-specific kept revision against the latest device document', async () => {
      await harness.useTarget('device');
      await harness.enableDeviceGatewaySettings();
      const { readGatewayChoiceOnDaemon } =
        await import('../canopy-runtime/daemon-local-model-gateway-route');
      const local = await localModelGatewayStore.readLocalModelGateway();
      if (!local?.baseUrl) throw new Error('Missing device gateway');
      const accountId = 'choice-account';
      const hosted = {
        baseUrl: 'https://other.example.test',
        displayName: null,
        revision: 'r1',
      };
      const none = { choice: null, needsHosted: false };
      expect(await readGatewayChoiceOnDaemon({ accountId: null })).toEqual(
        none,
      );
      expect(await readGatewayChoiceOnDaemon({ accountId })).toEqual({
        choice: null,
        needsHosted: true,
      });
      expect(
        await readGatewayChoiceOnDaemon({
          accountId,
          hosted: { ...hosted, baseUrl: local.baseUrl },
        }),
      ).toEqual(none);
      expect(await readGatewayChoiceOnDaemon({ accountId, hosted })).toEqual({
        needsHosted: false,
        choice: {
          deviceBaseUrl: local.baseUrl,
          deviceDisplayName: local.displayName,
          accountBaseUrl: hosted.baseUrl,
          accountDisplayName: null,
          accountRevision: 'r1',
        },
      });
      await localModelGatewayStore.recordLocalModelGatewayKeptAccountChoice(
        accountId,
        local.revision,
      );
      expect(await readGatewayChoiceOnDaemon({ accountId, hosted })).toEqual(
        none,
      );
      expect(
        (await readGatewayChoiceOnDaemon({ accountId: 'other', hosted }))
          .choice,
      ).not.toBeNull();
      mockDeviceRun.mockRejectedValueOnce(new Error(SECRET));
      const choice = handlers.get(
        IPC_CHANNELS.localModelGatewayMigrationChoiceRead,
      );
      if (!choice) throw new Error('Missing migration choice read');
      expect(await choice(event)).toEqual({
        ok: false,
        error: { code: 'failed' },
      });
      expect(mockDeviceRun).toHaveBeenLastCalledWith(
        'core.config.localModelGateway.migrationChoice',
        expect.any(Function),
      );
    });
  });
}
