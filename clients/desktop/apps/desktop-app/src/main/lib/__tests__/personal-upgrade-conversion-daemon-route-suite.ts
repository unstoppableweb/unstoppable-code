import { standIn } from '@canopy/core-runtime/platform/testing';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { INTERFACE_RELAY_ALLOWLIST } from '../../canopy-runtime/renderer-relay/interface-allowlist.generated';
import { CanopyClientError } from '@canopy/core-client';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS } from '@canopy/protocol/canopy-core';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import * as daemonHealth from '../../canopy-runtime/electron-daemon-health';
import {
  isAdminMethod,
  relayAllows,
} from '../../canopy-runtime/renderer-relay/surface-allowlist';
import { createPersonalUpgradeHostResponder } from '../../services/personal-upgrade-host-responder';
import {
  convertPersonalProjectsOnDaemon,
  getPersonalUpgradeStatusOnDaemon,
  resetDaemonPersonalUpgradeHostBridgeForTests,
  selectDaemonPersonalUpgradeConversion,
} from '../daemon-personal-upgrade-conversion-route';
import * as paths from '../paths';
import * as windowSend from '../window-send';

const operationId = '11111111-1111-4111-8111-111111111111';
const organizationId = '33333333-3333-4333-8333-333333333333';
const projectId = '44444444-4444-4444-8444-444444444444';
const request = { operationId, organizationId, workspaceIds: ['ws-1'] };
const status = (): ReturnType<typeof getPersonalUpgradeStatusOnDaemon> =>
  getPersonalUpgradeStatusOnDaemon({ operationId });

interface Service {
  readonly latched?: boolean;
  readonly root?: string;
  readonly anotherBuild?: boolean;
  readonly offers?: boolean;
  readonly contextError?: Error;
  readonly connectError?: Error;
  readonly answer?: (
    operation: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
}

function startService(service: Service): {
  get: jest.Mock;
  sent: jest.Mock<Promise<unknown>, [string, Record<string, unknown>]>;
  health: daemonHealth.ElectronDaemonHealth;
} {
  const sent = jest.fn<Promise<unknown>, [string, Record<string, unknown>]>(
    service.answer ??
      ((): Promise<unknown> => Promise.resolve({ operation: null })),
  );
  const get = jest.fn(() =>
    service.connectError
      ? Promise.reject(service.connectError)
      : Promise.resolve({
          client: {
            identity: { authorityId: 'auth' },
            manifest: {
              has: (kind: string, operation: string): boolean =>
                kind === 'operations' &&
                service.offers !== false &&
                (operation === 'core.workspace.personalUpgrade.convert' ||
                  operation === 'core.workspace.personalUpgrade.status'),
            },
            signal: new AbortController().signal,
            instruction: sent,
          },
        }),
  );
  const health = jest
    .requireActual<typeof daemonHealth>(
      '../../canopy-runtime/electron-daemon-health',
    )
    .createElectronDaemonHealth({ warn: jest.fn(), info: jest.fn() });
  jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue(health);
  if (service.latched) jest.spyOn(health, 'isLatched').mockReturnValue(true);
  const context = jest.spyOn(daemonAccess, 'getElectronDaemonFilesContext');
  if (service.contextError) context.mockRejectedValue(service.contextError);
  else
    context.mockResolvedValue({
      authorityId: 'auth',
      canonicalDataRoot: service.root ?? paths.getDataDir(),
    });
  jest
    .spyOn(daemonAccess, 'isAdmittedAnotherBuildDaemon')
    .mockReturnValue(service.anotherBuild === true);
  jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue(
    standIn<ReturnType<typeof daemonAccess.getElectronDaemonConnections>>({
      get,
    }),
  );
  return { get, sent, health };
}

export function registerPersonalUpgradeConversionDaemonRouteSuite(): void {
  describe('moving personal projects to an organization', () => {
    afterEach(() => {
      resetDaemonPersonalUpgradeHostBridgeForTests();
      jest.restoreAllMocks();
    });

    test('leaves legacy ownership on this computer without opening a connection', async () => {
      const ownership: readonly StorageOwnershipRow[] = [
        ...STORAGE_OWNERSHIP.filter(
          (row) => row.id !== 'personal_organization_upgrade',
        ),
        {
          id: 'personal_organization_upgrade',
          transitionOwner: 'legacy',
          currentWriters: ['electron_main'],
          schemaVersion: 1,
          backupPolicy: 'none',
        },
      ];
      const connections = jest.spyOn(
        daemonAccess,
        'getElectronDaemonConnections',
      );
      expect(selectDaemonPersonalUpgradeConversion()).toBe(true);
      expect(selectDaemonPersonalUpgradeConversion(ownership)).toBe(false);
      expect(
        await getPersonalUpgradeStatusOnDaemon({ operationId, ownership }),
      ).toBeNull();
      expect(
        await convertPersonalProjectsOnDaemon({ request, ownership }),
      ).toBeNull();
      expect(connections).not.toHaveBeenCalled();
    });

    test('converts, reports progress and acknowledges the result with only the conversion grant', async () => {
      const operation = {
        operationId,
        accountId: 'acct-1',
        organizationId,
        selection: ['ws-1'],
        projects: [
          {
            workspaceId: 'ws-1',
            stage: 'complete',
            outcome: 'moved',
            projectId,
          },
        ],
        updatedAt: '2026-12-19T20:00:00.000Z',
      };
      const { get, sent } = startService({
        answer: (_operation, params) =>
          Promise.resolve({
            operation: params.acknowledgeTerminal ? null : operation,
          }),
      });
      const retried = { ...request, retryWorkspaceIds: ['ws-1'] };
      expect(
        await convertPersonalProjectsOnDaemon({
          request: retried,
          retry: true,
        }),
      ).toEqual({ operation });
      expect(sent.mock.calls[0]?.slice(0, 2)).toEqual([
        'core.workspace.personalUpgrade.convert',
        { ...retried, retry: true },
      ]);
      expect(await status()).toEqual({ operation });
      expect(
        await getPersonalUpgradeStatusOnDaemon({
          operationId,
          acknowledgeTerminal: true,
        }),
      ).toEqual({ operation: null });
      const read = 'core.workspace.personalUpgrade.status';
      expect(sent.mock.calls.slice(1).map((call) => call.slice(0, 2))).toEqual([
        [read, { operationId }],
        [read, { operationId, acknowledgeTerminal: true }],
      ]);
      expect(get).toHaveBeenCalledWith(
        expect.objectContaining({
          grants: [CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS.write],
        }),
        expect.any(AbortSignal),
      );
    });

    test('an older service that cannot convert is told apart from a failure', async () => {
      const { sent } = startService({ offers: false });
      expect(await status()).toBeNull();
      expect(sent).not.toHaveBeenCalled();
    });

    test.each(['status', 'convert', 'hostRequests', 'hostRespond'])(
      'no window may call %s directly',
      (name) => {
        const operation = `core.workspace.personalUpgrade.${name}`;
        expect(isAdminMethod(operation)).toBe(true);
        const modes = Object.values(INTERFACE_RELAY_ALLOWLIST);
        expect(modes.length).toBeGreaterThan(0);
        for (const mode of modes) {
          const kinds = Object.values(mode);
          expect(kinds.length).toBeGreaterThan(0);
          for (const kind of kinds) expect(kind).not.toContain(operation);
        }
        for (const surface of ['main', 'app-advisor'] as const)
          for (const kind of ['query', 'instruction', 'stream'] as const)
            expect(relayAllows(surface, kind, operation, 'authority')).toBe(
              false,
            );
      },
    );

    const lapsed = new CanopyClientError({
      kind: 'not_found',
      message: DAEMON_LEASE_REQUIRED_MESSAGE,
      retry: { kind: 'never' },
    });
    test.each<[string, Service, string, number]>([
      ['has stopped', { latched: true }, 'unavailable', 0],
      [
        'refuses the connection',
        { contextError: new Error('socket refused') },
        'unavailable',
        0,
      ],
      [
        'does not answer',
        { connectError: markUnreachable(new Error('down'), 'connect_timeout') },
        'unavailable',
        0,
      ],
      [
        'serves another data folder',
        { root: '/nonexistent-foreign-canopy-root' },
        'unavailable',
        0,
      ],
      ['is another build', { anotherBuild: true }, 'unavailable', 0],
      [
        'dropped this session',
        { answer: (): Promise<unknown> => Promise.reject(lapsed) },
        'unavailable',
        1,
      ],
      [
        'sends a malformed answer',
        {
          answer: (): Promise<{ operation: string }> =>
            Promise.resolve({ operation: 'malformed' }),
        },
        'internal',
        1,
      ],
    ])(
      'reports an error when the service %s',
      async (_state, service, kind, requests) => {
        const { sent } = startService(service);
        await expect(status()).rejects.toMatchObject({ payload: { kind } });
        expect(sent).toHaveBeenCalledTimes(requests);
        await expect(
          convertPersonalProjectsOnDaemon({ request }),
        ).rejects.toMatchObject({ payload: { kind } });
      },
    );

    test('a service that does not answer is shown to the user as unavailable', async () => {
      const { health } = startService({
        connectError: markUnreachable(new Error('down'), 'connect_timeout'),
      });
      await expect(status()).rejects.toBeDefined();
      expect(health.getStatus()).toMatchObject({
        state: 'unavailable',
        reason: 'connect_timeout',
      });
      health.stop();
    });

    test('switching the active organization tells every window', async () => {
      const send = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);
      const reply = jest.fn(() => Promise.resolve({ ok: true as const }));
      await createPersonalUpgradeHostResponder().handle(
        {
          requestId: 'switched',
          deadlineAtMs: Date.now() + 30_000,
          method: 'notifyContextSwitched',
          organizationId,
        },
        reply,
      );
      const requestId: unknown = expect.any(String);
      expect(send).toHaveBeenCalledWith(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, {
        requestId,
      });
      expect(reply).toHaveBeenCalledWith({
        requestId: 'switched',
        kind: 'notified',
      });
    });

    const created = {
      ok: true as const,
      organizationProjectId: projectId,
      localWorkspaceId: 'ws-1',
    };
    test.each<
      [
        string,
        {
          accounts?: string[];
          organizations?: string[];
          capabilities?: string[];
        },
        object[],
      ]
    >([
      [
        'creates it for the signed-in member',
        {},
        [
          { kind: 'before-mutation' },
          { kind: 'member-created', projectId },
          { kind: 'complete', outcome: created },
        ],
      ],
      [
        'refuses another account',
        { accounts: ['acct-other'] },
        [{ kind: 'error', code: 'account-changed' }],
      ],
      [
        'refuses when the account changes before anything is created',
        { accounts: ['acct-1', 'acct-1', 'acct-other'] },
        [{ kind: 'error', code: 'account-changed' }],
      ],
      [
        'refuses an organization the account may not use',
        { organizations: [] },
        [{ kind: 'error', code: 'destination-unavailable' }],
      ],
      [
        'refuses when members may not create projects',
        { capabilities: [] },
        [{ kind: 'error', code: 'destination-unavailable' }],
      ],
    ])(
      'an organization project: %s',
      async (
        _rule,
        { accounts = [], organizations, capabilities },
        expected,
      ) => {
        const signedIn = [...accounts];
        const replies: object[] = [];
        const creations: (string | undefined)[] = [];
        await createPersonalUpgradeHostResponder({
          getAccountState: () =>
            Promise.resolve({
              accountId:
                (signedIn.length > 1 ? signedIn.shift() : signedIn[0]) ??
                'acct-1',
              epoch: 7,
            }),
          loadCredentials: () =>
            Promise.resolve({
              baseUrl: 'https://cloud.test',
              apiKey: 'key',
              capabilities: capabilities ?? ['org-member-code-projects-v1'],
            }),
          readPolicy: (accountId) =>
            Promise.resolve({
              accountId,
              organizationIds: organizations ?? [organizationId],
              excludedOrganizationIds: [],
            }),
          resolveWorkspacePath: () => Promise.resolve('/projects/one'),
          createSingle: async (project, options) => {
            await options?.beforeMutation?.();
            creations.push(project.folderPath);
            await options?.onMemberCreated?.(projectId);
            return created;
          },
        }).handle(
          {
            requestId: 'create',
            deadlineAtMs: Date.now() + 30_000,
            method: 'createSingle',
            accountId: 'acct-1',
            organizationId,
            workspaceId: 'ws-1',
            workspaceName: 'Workspace One',
            creationKey: 'key-hash',
          },
          (reply) => {
            replies.push(reply);
            return Promise.resolve({ ok: true });
          },
        );
        expect(replies).toEqual(
          expected.map((reply) => ({ requestId: 'create', ...reply })),
        );
        expect(creations).toEqual(expected.length > 1 ? ['/projects/one'] : []);
      },
    );
  });
}
