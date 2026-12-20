/**
 * CAN-9912 desktop daemon route golden suite for:
 * 1. `personal-organization-upgrade:list` -> `core.workspace.personalUpgrade.list`
 * 2. `workspace:list-adhoc-multi-repo-join-options` -> `core.workspace.adhocMultiRepoJoinOptions.list`
 *    (daemon-ready client + local single-repo `repoPath` projection; IPC wiring follows #14443)
 */
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  createDaemonAdhocJoinOptionsAccess,
  DAEMON_ADHOC_JOIN_OPTIONS_PLATFORMS,
  selectDaemonAdhocJoinOptions,
  type DaemonAdhocJoinOptionsClient,
} from '../electron-daemon-adhoc-join-access';
import type { ElectronDaemonSession } from '../electron-daemon-connection';
import { projectDaemonAdhocJoinOptionsToLegacy } from '../../lib/daemon-adhoc-join-route';
import {
  createDaemonPersonalUpgradeListRoute,
  DAEMON_PERSONAL_UPGRADE_LIST_PLATFORMS,
  selectDaemonPersonalUpgradeList,
  type DaemonPersonalUpgradeListClient,
} from '../../lib/daemon-personal-upgrade-route';

function createFakeManifest(
  operation: string,
  offered: boolean,
): DaemonPersonalUpgradeListClient['manifest'] {
  const operations = new Set<string>(offered ? [operation] : []);
  return {
    operations,
    events: new Set<string>(),
    streams: new Set<string>(),
    has: (section, name) => section === 'operations' && operations.has(name),
  };
}

const FAKE_IDENTITY: DaemonPersonalUpgradeListClient['identity'] = {
  connectionId: 'conn-test',
  authorityId: 'local',
  runtimeId: 'runtime-test',
  hostId: 'host-test',
  daemonEpoch: 'epoch-test',
  profile: 'core+worker',
  buildVersion: 'test',
  protocolVersion: 1,
};

function createPersonalUpgradeFakeClient(options: {
  readonly offered?: boolean;
  readonly query?: DaemonPersonalUpgradeListClient['query'];
}): DaemonPersonalUpgradeListClient {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    close: () => Promise.resolve(undefined),
    instruction: () => Promise.reject(new Error('unexpected instruction')),
    identity: FAKE_IDENTITY,
    manifest: createFakeManifest(
      'core.workspace.personalUpgrade.list',
      options.offered ?? true,
    ),
    query:
      options.query ??
      (() =>
        Promise.resolve({
          projects: [
            { workspaceId: 'ws-1', name: 'Alpha', kind: 'single-repo' },
            { workspaceId: 'ws-2', name: 'Combo', kind: 'multi-repo' },
          ],
        })),
  };
}

function createAdhocJoinFakeClient(options: {
  readonly offered?: boolean;
  readonly query?: DaemonAdhocJoinOptionsClient['query'];
}): DaemonAdhocJoinOptionsClient {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    close: () => Promise.resolve(undefined),
    instruction: () => Promise.reject(new Error('unexpected instruction')),
    identity: FAKE_IDENTITY,
    manifest: createFakeManifest(
      'core.workspace.adhocMultiRepoJoinOptions.list',
      options.offered ?? true,
    ),
    query:
      options.query ??
      (() =>
        Promise.resolve({
          options: [
            {
              id: 'ws-single',
              name: 'Single',
              color: '#3b82f6',
              isMultiRepo: false,
              repoCount: 1,
              temporary: false,
            },
            {
              id: 'ws-multi',
              name: 'Multi',
              isMultiRepo: true,
              repoCount: 2,
              temporary: true,
            },
          ],
        })),
  };
}

export function registerDaemonWorkspaceAccRouteSuite(): void {
  describe('CAN-9912 daemon personal-organization-upgrade:list route', () => {
    it('selects darwin, linux, and win32', () => {
      expect(DAEMON_PERSONAL_UPGRADE_LIST_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(selectDaemonPersonalUpgradeList('darwin')).toBe(true);
      expect(selectDaemonPersonalUpgradeList('linux')).toBe(true);
      expect(selectDaemonPersonalUpgradeList('win32')).toBe(true);
      expect(selectDaemonPersonalUpgradeList(null)).toBe(false);
    });

    it('queries core.workspace.personalUpgrade.list and fails closed when latched or unoffered', async () => {
      let latched = false;
      let client = createPersonalUpgradeFakeClient({});
      const sessionController = new AbortController();
      const session: ElectronDaemonSession<DaemonPersonalUpgradeListClient> = {
        signal: sessionController.signal,
        get client() {
          return client;
        },
        lease: {
          state: 'active',
          lease: {
            leaseId: 'lease-personal-upgrade-list',
            clientInstanceId: 'electron-main:personal-upgrade-list',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            renewAfterMs: 15_000,
            revision: 1,
          },
          register: (): (() => void) => (): void => undefined,
        },
        close: () => Promise.resolve(undefined),
      };
      const route = createDaemonPersonalUpgradeListRoute({
        operations: ['core.workspace.personalUpgrade.list'],
        clientInstanceId: 'electron-main:personal-upgrade-list',
        grants: ['core.workspace.read'],
        selected: () => true,
        unavailable: () =>
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'unavailable',
            retry: { kind: 'same_request' },
          }),
        notOffered: () =>
          new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'not offered',
            retry: { kind: 'never' },
          }),
        connections: () => ({
          get: (): Promise<
            ElectronDaemonSession<DaemonPersonalUpgradeListClient>
          > => Promise.resolve(session),
          idle: (): Promise<boolean> => Promise.resolve(false),
        }),
        filesContext: () =>
          Promise.resolve({
            authorityId: 'local',
            canonicalDataRoot: '/tmp/data',
          }),
        sameDataRoot: () => Promise.resolve(true),
        health: {
          isLatched: () => latched,
          enableConsumer: () => undefined,
          noteFallback: () => undefined,
        },
        onLeaseActive: () => (): void => undefined,
        adoptOwner: () => Promise.resolve(undefined),
        isAnotherBuild: () => false,
        handoverBoundMs: 10,
        rpcTimeoutMs: 5_000,
      });

      const projects = await route.listPersonalProjects();
      expect(projects).toEqual([
        { workspaceId: 'ws-1', name: 'Alpha', kind: 'single-repo' },
        { workspaceId: 'ws-2', name: 'Combo', kind: 'multi-repo' },
      ]);

      const aborted = new AbortController();
      aborted.abort(new Error('stop'));
      await expect(route.listPersonalProjects(aborted.signal)).rejects.toThrow(
        'stop',
      );

      latched = true;
      await expect(route.listPersonalProjects()).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });

      latched = false;
      route.resetForTests();
      client = createPersonalUpgradeFakeClient({ offered: false });
      await expect(route.listPersonalProjects()).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
      });
    });
  });

  describe('CAN-9912 daemon adhoc-join-options access and legacy projection', () => {
    it('selects darwin, linux, and win32, queries daemon, and projects local single-repo repoPath', async () => {
      expect(DAEMON_ADHOC_JOIN_OPTIONS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(selectDaemonAdhocJoinOptions('win32')).toBe(true);

      let latched = false;
      const client = createAdhocJoinFakeClient({});
      const sessionController = new AbortController();
      const session: ElectronDaemonSession<DaemonAdhocJoinOptionsClient> = {
        signal: sessionController.signal,
        get client() {
          return client;
        },
        lease: {
          state: 'active',
          lease: {
            leaseId: 'lease-adhoc-join-options',
            clientInstanceId: 'electron-main:adhoc-join-options',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            renewAfterMs: 15_000,
            revision: 1,
          },
          register: (): (() => void) => (): void => undefined,
        },
        close: () => Promise.resolve(undefined),
      };
      const access = createDaemonAdhocJoinOptionsAccess({
        operations: ['core.workspace.adhocMultiRepoJoinOptions.list'],
        clientInstanceId: 'electron-main:adhoc-join-options',
        grants: ['core.workspace.read'],
        selected: () => true,
        unavailable: () =>
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'unavailable',
            retry: { kind: 'same_request' },
          }),
        notOffered: () =>
          new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'not offered',
            retry: { kind: 'never' },
          }),
        connections: () => ({
          get: (): Promise<
            ElectronDaemonSession<DaemonAdhocJoinOptionsClient>
          > => Promise.resolve(session),
          idle: (): Promise<boolean> => Promise.resolve(false),
        }),
        filesContext: () =>
          Promise.resolve({
            authorityId: 'local',
            canonicalDataRoot: '/tmp/data',
          }),
        sameDataRoot: () => Promise.resolve(true),
        health: {
          isLatched: () => latched,
          enableConsumer: () => undefined,
          noteFallback: () => undefined,
        },
        onLeaseActive: () => (): void => undefined,
        adoptOwner: () => Promise.resolve(undefined),
        isAnotherBuild: () => false,
        handoverBoundMs: 10,
        rpcTimeoutMs: 5_000,
      });

      const wire = await access.listOptions('ws-source');
      const legacy = await projectDaemonAdhocJoinOptionsToLegacy(wire, (id) =>
        Promise.resolve(id === 'ws-single' ? '/local/repos/single' : undefined),
      );
      expect(legacy).toEqual({
        options: [
          {
            id: 'ws-single',
            name: 'Single',
            color: '#3b82f6',
            isMultiRepo: false,
            repoCount: 1,
            temporary: false,
            repoPath: '/local/repos/single',
          },
          {
            id: 'ws-multi',
            name: 'Multi',
            color: '',
            isMultiRepo: true,
            repoCount: 2,
            temporary: true,
          },
        ],
      });

      latched = true;
      await expect(access.listOptions('ws-source')).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
    });
  });
}
