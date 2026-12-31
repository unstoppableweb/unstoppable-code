import { dirname } from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS,
  LOCAL_MODEL_GATEWAY_READ,
} from '@canopy/protocol/canopy-core';
import type * as DaemonConnection from '../canopy-runtime/electron-daemon-connection';
import { getLocalModelGatewayStorePath } from '../lib/paths';
import { DESKTOP_IPC_CALLER } from './helpers/credential-validate-harness';
import {
  installInProcessGatewayCustody,
  type InProcessGatewayCustody,
} from './helpers/in-process-gateway-custody';
import type { ModelGatewayHarness } from './helpers/model-gateway-credential-harness';

let mockCustody: InProcessGatewayCustody | null = null;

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
          ...(mockCustody ? { custody: mockCustody.custody } : {}),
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

async function deviceGateway(): Promise<{
  readonly baseUrl: string | null;
  readonly displayName: string | null;
  readonly revision: string;
} | null> {
  if (!mockCustody) throw new Error('No gateway custody is attached');
  const device = await mockCustody.custody.readDevice();
  if (device.kind !== 'ok') throw new Error('No device gateway record');
  return device.gateway;
}

const event = {
  sender: { isDestroyed: (): boolean => false, send: (): void => undefined },
} as unknown as IpcMainInvokeEvent;
export function registerLocalModelGatewayGoldenSuite(
  getHarness: () => ModelGatewayHarness,
): void {
  describe('device gateway projections on the daemon', () => {
    let harness: ModelGatewayHarness;
    const handlers = new Map<string, (event: IpcMainInvokeEvent) => unknown>();
    beforeAll(() => {
      harness = getHarness();
      for (const [channel, handler] of jest.mocked(ipcMain).handle.mock.calls) {
        handlers.set(channel, handler);
      }
    });
    beforeEach(async () => {
      mockCustody = await installInProcessGatewayCustody();
      harness.useCustody(mockCustody);
    });
    afterEach(() => {
      harness.useCustody(null);
      mockCustody?.dispose();
      mockCustody = null;
    });

    it('discards a hosted conflict if the sign-in changes while the settings bridge is reading', async () => {
      await harness.useTarget('device');
      await harness.enableDeviceGatewaySettings();
      const local = await deviceGateway();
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
      const local = await deviceGateway();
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
      expect(
        await mockCustody?.custody.recordKeptAccountChoice({
          accountId,
          revision: local.revision,
        }),
      ).toEqual({ kind: 'ok' });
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
