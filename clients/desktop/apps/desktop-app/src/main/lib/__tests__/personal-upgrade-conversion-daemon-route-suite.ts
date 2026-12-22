import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import { CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS } from '@canopy/protocol/canopy-core';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import { INTERFACE_RELAY_ALLOWLIST } from '../../canopy-runtime/renderer-relay/interface-allowlist.generated';
import {
  isAdminMethod,
  relayAllows,
} from '../../canopy-runtime/renderer-relay/surface-allowlist';
import {
  convertPersonalProjectsOnDaemon,
  DAEMON_PERSONAL_UPGRADE_CONVERSION_PLATFORMS,
  getPersonalUpgradeStatusOnDaemon,
  resetDaemonPersonalUpgradeHostBridgeForTests,
  selectDaemonPersonalUpgradeConversion,
} from '../daemon-personal-upgrade-conversion-route';
import { createPersonalUpgradeHostResponder } from '../../services/personal-upgrade-host-responder';
import * as paths from '../paths';
import * as windowSend from '../window-send';

const OP_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const PROJ_ID = '44444444-4444-4444-8444-444444444444';
const UPDATED_AT = '2026-12-19T20:00:00.000Z';

const BASE_OWNERSHIP: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP;

const LEGACY_OWNERSHIP: readonly StorageOwnershipRow[] = [
  ...BASE_OWNERSHIP.filter((row) => row.id !== 'personal_organization_upgrade'),
  {
    id: 'personal_organization_upgrade',
    transitionOwner: 'legacy',
    currentWriters: ['electron_main'],
    schemaVersion: 1,
    backupPolicy: 'none',
  },
];

const DAEMON_OWNERSHIP: readonly StorageOwnershipRow[] = BASE_OWNERSHIP;

export function registerPersonalUpgradeConversionDaemonRouteSuite(): void {
  describe('daemon-personal-upgrade-conversion-route (CAN-9912 L6)', () => {
    afterEach(() => {
      resetDaemonPersonalUpgradeHostBridgeForTests();
      jest.restoreAllMocks();
    });

    test('enables win32/darwin/linux, excludes renderer relay, selects compiled daemon ownership, and stays unselected under legacy ownership', async () => {
      expect(DAEMON_PERSONAL_UPGRADE_CONVERSION_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });

      const ops = [
        'core.workspace.personalUpgrade.status',
        'core.workspace.personalUpgrade.convert',
        'core.workspace.personalUpgrade.hostRequests',
        'core.workspace.personalUpgrade.hostRespond',
      ] as const;
      for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST)) {
        for (const kind of Object.values(mode)) {
          for (const op of ops) {
            expect(kind).not.toContain(op);
          }
        }
      }
      for (const op of ops) {
        expect(isAdminMethod(op)).toBe(true);
        expect(relayAllows('main', 'instruction', op, 'authority')).toBe(false);
        expect(relayAllows('app-advisor', 'instruction', op, 'authority')).toBe(
          false,
        );
      }

      expect(selectDaemonPersonalUpgradeConversion()).toBe(true);
      expect(selectDaemonPersonalUpgradeConversion(LEGACY_OWNERSHIP)).toBe(
        false,
      );

      const getConnectionsSpy = jest.spyOn(
        daemonAccess,
        'getElectronDaemonConnections',
      );
      expect(
        await getPersonalUpgradeStatusOnDaemon({
          operationId: OP_ID,
          ownership: LEGACY_OWNERSHIP,
        }),
      ).toBeNull();
      expect(
        await convertPersonalProjectsOnDaemon({
          request: {
            operationId: OP_ID,
            organizationId: ORG_ID,
            workspaceIds: ['ws-1'],
          },
          ownership: LEGACY_OWNERSHIP,
        }),
      ).toBeNull();
      expect(getConnectionsSpy).not.toHaveBeenCalled();
    });

    test('dispatches status and convert on electron-main:personal-upgrade-conversion with peer write grant', async () => {
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
      const setConsumerEnabledSpy = jest.spyOn(
        getElectronDaemonHealth(),
        'setConsumerEnabled',
      );
      const sampleOperation = {
        operationId: OP_ID,
        accountId: 'acct-1',
        organizationId: ORG_ID,
        selection: ['ws-1'],
        projects: [
          {
            workspaceId: 'ws-1',
            stage: 'complete' as const,
            outcome: 'moved' as const,
            projectId: PROJ_ID,
          },
        ],
        updatedAt: UPDATED_AT,
      };
      const instruction = jest.fn(
        (op: string, params: Record<string, unknown>): Promise<unknown> => {
          if (op === 'core.workspace.personalUpgrade.status') {
            return Promise.resolve({
              operation: params['acknowledgeTerminal'] ? null : sampleOperation,
            });
          }
          return Promise.resolve({ operation: sampleOperation });
        },
      );
      const advertised = new Set<string>([
        'core.workspace.personalUpgrade.status',
        'core.workspace.personalUpgrade.convert',
      ]);
      const getConn = jest.fn(() =>
        Promise.resolve({
          client: {
            identity: {
              runtimeId: 'rt-1',
              hostId: 'local',
              authorityId: 'auth-test',
            },
            manifest: {
              has: (_kind: string, op: string): boolean => advertised.has(op),
            },
            signal: new AbortController().signal,
            instruction,
          },
        }),
      );
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          canonicalDataRoot: paths.getDataDir(),
        });
      jest
        .spyOn(daemonAccess, 'isAdmittedAnotherBuildDaemon')
        .mockReturnValue(false);
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: getConn,
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);

      const statusResult = await getPersonalUpgradeStatusOnDaemon({
        operationId: OP_ID,
        ownership: DAEMON_OWNERSHIP,
      });
      expect(statusResult).toEqual({ operation: sampleOperation });
      expect(setConsumerEnabledSpy).toHaveBeenCalledWith(
        'personal_upgrade_conversion',
        true,
      );
      expect(setConsumerEnabledSpy).not.toHaveBeenCalledWith(
        'worktree_reads',
        expect.anything(),
      );

      const ackResult = await getPersonalUpgradeStatusOnDaemon({
        operationId: OP_ID,
        acknowledgeTerminal: true,
        ownership: DAEMON_OWNERSHIP,
      });
      expect(ackResult).toEqual({ operation: null });

      const convertResult = await convertPersonalProjectsOnDaemon({
        request: {
          operationId: OP_ID,
          organizationId: ORG_ID,
          workspaceIds: ['ws-1'],
          retryWorkspaceIds: ['ws-1'],
        },
        retry: true,
        ownership: DAEMON_OWNERSHIP,
      });
      expect(convertResult).toEqual({ operation: sampleOperation });

      expect(getConn).toHaveBeenCalledWith(
        expect.objectContaining({
          clientInstanceId: 'electron-main:personal-upgrade-conversion',
          interfaceKind: 'desktop',
          grants: [CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS.write],
        }),
        expect.any(AbortSignal),
      );

      // Unadvertised operations return null.
      advertised.clear();
      expect(
        await getPersonalUpgradeStatusOnDaemon({
          operationId: OP_ID,
          ownership: DAEMON_OWNERSHIP,
        }),
      ).toBeNull();
    });

    test('fails closed on latched health, unreachable daemon, lapsed lease, and client errors', async () => {
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true);
      await expect(
        getPersonalUpgradeStatusOnDaemon({
          operationId: OP_ID,
          ownership: DAEMON_OWNERSHIP,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });

      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockRejectedValue(new Error('socket refused'));
      await expect(
        convertPersonalProjectsOnDaemon({
          request: {
            operationId: OP_ID,
            organizationId: ORG_ID,
            workspaceIds: ['ws-1'],
          },
          ownership: DAEMON_OWNERSHIP,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });

      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          canonicalDataRoot: paths.getDataDir(),
        });
      jest
        .spyOn(daemonAccess, 'isAdmittedAnotherBuildDaemon')
        .mockReturnValue(false);
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () =>
          Promise.resolve({
            client: {
              identity: {
                runtimeId: 'rt-1',
                hostId: 'local',
                authorityId: 'auth-test',
              },
              manifest: { has: () => true },
              signal: new AbortController().signal,
              instruction: () =>
                Promise.reject(
                  new CanopyClientError({
                    kind: 'not_found',
                    message: DAEMON_LEASE_REQUIRED_MESSAGE,
                    retry: { kind: 'never' },
                  }),
                ),
            },
          }),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      await expect(
        getPersonalUpgradeStatusOnDaemon({
          operationId: OP_ID,
          ownership: DAEMON_OWNERSHIP,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });

      const noteFallbackSpy = jest.spyOn(
        getElectronDaemonHealth(),
        'noteFallback',
      );
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () =>
          Promise.reject(markUnreachable(new Error('down'), 'connect_timeout')),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      await expect(
        getPersonalUpgradeStatusOnDaemon({
          operationId: OP_ID,
          ownership: DAEMON_OWNERSHIP,
        }),
      ).rejects.toBeInstanceOf(CanopyOperationError);
      expect(noteFallbackSpy).toHaveBeenCalledWith(
        'personal_upgrade_conversion',
        'connect_timeout',
      );

      // Mismatched canonicalDataRoot fails closed without contacting daemon.
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          canonicalDataRoot: '/nonexistent-foreign-canopy-root',
        });
      const wrongRootGet = jest.fn();
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: wrongRootGet,
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      await expect(
        getPersonalUpgradeStatusOnDaemon({
          operationId: OP_ID,
          ownership: DAEMON_OWNERSHIP,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(wrongRootGet).not.toHaveBeenCalled();

      // Another-build daemon fails closed without issuing the instruction.
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          canonicalDataRoot: paths.getDataDir(),
        });
      jest
        .spyOn(daemonAccess, 'isAdmittedAnotherBuildDaemon')
        .mockReturnValue(true);
      const otherBuildInstruction = jest.fn();
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () =>
          Promise.resolve({
            client: {
              identity: {
                runtimeId: 'rt-other',
                hostId: 'local',
                authorityId: 'auth-test',
                buildVersion: 'other-build',
              },
              manifest: { has: () => true },
              signal: new AbortController().signal,
              instruction: otherBuildInstruction,
            },
          }),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      await expect(
        getPersonalUpgradeStatusOnDaemon({
          operationId: OP_ID,
          ownership: DAEMON_OWNERSHIP,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(otherBuildInstruction).not.toHaveBeenCalled();

      // Malformed wire result wraps into typed CanopyOperationError (not raw ZodError).
      jest
        .spyOn(daemonAccess, 'isAdmittedAnotherBuildDaemon')
        .mockReturnValue(false);
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () =>
          Promise.resolve({
            client: {
              identity: {
                runtimeId: 'rt-1',
                hostId: 'local',
                authorityId: 'auth-test',
              },
              manifest: { has: () => true },
              signal: new AbortController().signal,
              instruction: () => Promise.resolve({ operation: 'malformed' }),
            },
          }),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      await expect(
        getPersonalUpgradeStatusOnDaemon({
          operationId: OP_ID,
          ownership: DAEMON_OWNERSHIP,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'internal' },
      });
    });

    // Census surface: dynamic:CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT
    test('a daemon context switch sends the account notice to every window', async () => {
      const send = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);
      const replies: unknown[] = [];

      await createPersonalUpgradeHostResponder().handle(
        {
          requestId: 'req-window-notice',
          deadlineAtMs: Date.now() + 30_000,
          method: 'notifyContextSwitched',
          organizationId: ORG_ID,
        },
        (reply) => {
          replies.push(reply);
          return Promise.resolve({ ok: true });
        },
      );

      expect(send.mock.calls).toEqual([
        [
          CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
          { requestId: expect.any(String) as unknown },
        ],
      ]);
      expect(replies).toEqual([
        { requestId: 'req-window-notice', kind: 'notified' },
      ]);
    });

    test('peer host responder enforces account/policy authorization fences and forwards member-created checkpoints', async () => {
      const replies: unknown[] = [];
      let notified = 0;
      const responder = createPersonalUpgradeHostResponder({
        getAccountState: () =>
          Promise.resolve({ accountId: 'acct-1', epoch: 7 }),
        loadCredentials: (accountId: string) =>
          Promise.resolve({
            baseUrl: 'https://cloud.test',
            apiKey: `key-${accountId}`,
            capabilities: ['org-member-code-projects-v1'],
          }),
        readPolicy: (accountId: string) =>
          Promise.resolve({
            accountId,
            organizationIds: [ORG_ID],
            excludedOrganizationIds: [],
          }),
        resolveWorkspacePath: () => Promise.resolve('/tmp/fake-workspace'),
        createSingle: async (req, opts) => {
          expect(req.folderPath).toBe('/tmp/fake-workspace');
          await opts?.beforeMutation?.();
          await opts?.onMemberCreated?.(PROJ_ID);
          return {
            ok: true,
            organizationProjectId: PROJ_ID,
            localWorkspaceId: 'ws-1',
          };
        },
        notifyAccountChanged: () => {
          notified += 1;
        },
      });

      await responder.handle(
        {
          requestId: 'req-notify',
          deadlineAtMs: Date.now() + 30_000,
          method: 'notifyContextSwitched',
          organizationId: ORG_ID,
        },
        (reply) => {
          replies.push(reply);
          return Promise.resolve({ ok: true });
        },
      );
      expect(notified).toBe(1);
      expect(replies).toEqual([{ requestId: 'req-notify', kind: 'notified' }]);

      replies.length = 0;
      await responder.handle(
        {
          requestId: 'req-create',
          deadlineAtMs: Date.now() + 30_000,
          method: 'createSingle',
          accountId: 'acct-1',
          organizationId: ORG_ID,
          workspaceId: 'ws-1',
          workspaceName: 'Workspace One',
          creationKey: 'key-hash',
        },
        (reply) => {
          replies.push(reply);
          return Promise.resolve({ ok: true });
        },
      );
      expect(replies).toEqual([
        { requestId: 'req-create', kind: 'before-mutation' },
        {
          requestId: 'req-create',
          kind: 'member-created',
          projectId: PROJ_ID,
        },
        {
          requestId: 'req-create',
          kind: 'complete',
          outcome: {
            ok: true,
            organizationProjectId: PROJ_ID,
            localWorkspaceId: 'ws-1',
          },
        },
      ]);

      // Account mismatch fails closed before invoking materialization.
      replies.length = 0;
      await responder.handle(
        {
          requestId: 'req-wrong-acct',
          deadlineAtMs: Date.now() + 30_000,
          method: 'createSingle',
          accountId: 'acct-other',
          organizationId: ORG_ID,
          workspaceId: 'ws-1',
          workspaceName: 'Workspace One',
          creationKey: 'key-hash',
        },
        (reply) => {
          replies.push(reply);
          return Promise.resolve({ ok: true });
        },
      );
      expect(replies).toEqual([
        {
          requestId: 'req-wrong-acct',
          kind: 'error',
          code: 'account-changed',
        },
      ]);
    });
  });
}
