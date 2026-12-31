import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { W5AuthorityUnreachableError } from '@canopy/core-runtime/node/w5/file-store';
import type { W5RecordPortTransport } from '@canopy/core-runtime/node/w5/record-port/contract';
import { decodeIpcAppError } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import {
  __setDesktopW5FileStoreForTests,
  withW5Commit,
} from '../../lib/w5-commit-log-file-store';
import { nodeW5FileStore } from '../../lib/w5-file-store';
import {
  createW5DegradedStore,
  createW5HandoffStore,
  W5DaemonHandoffError,
} from '../../lib/w5-handoff-store';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5CaptureRequest } from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import { withW5RepositoryLock } from '../../lib/w5-repository-locks';
import {
  createW5DaemonRecordStore,
  installW5DaemonRecordStoreForTests,
} from '../../lib/w5-daemon-record-store';
import { WorktreeUpdateRefusedError } from '../../lib/worktree-update';
import type {
  SidebarItemGroup,
  SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import * as corePlatform from '@canopy/core-platform';
import * as bridgeWindow from '../../remote-control/host/bridge-window';
import * as coworkMigrationMap from '../../lib/cowork-migration-map';
import * as pathsModule from '../../lib/paths';
import { DESKTOP_PREFERENCES_CODEC } from '@canopy/core-runtime/node/preferences/domain';
import type { DomainPreferencesData } from '@canopy/core-runtime/node/preferences';
import { USAGE_DATA_KEYS } from '@canopy/desktop-shared/types';
import * as preferencesStore from '../../lib/preferences-store';
import {
  createPreferenceOutboxPort,
  PREFERENCE_OUTBOX_FILE_NAME,
  PreferenceOutboxStore,
  readPreferencesProjection,
} from '../../lib/preference-outbox';
import type { DaemonPreferencesClient } from '../preferences-daemon-client';
import * as sidebarItemGroupsLib from '../../lib/sidebar-item-groups';
import * as workspacePersistence from '../../lib/workspace-persistence';
import * as sidebarItemGroupsServiceModule from '../../services/sidebar-item-groups-service';
import * as worktreeAccess from '../electron-daemon-worktree-access';
import {
  DAEMON_SIDEBAR_GROUP_LIST_PLATFORMS,
  listSidebarItemGroupsOnDaemon,
  SIDEBAR_GROUP_LIST_DEADLINE,
  withSidebarGroupListFallbackDeadline,
} from '../daemon-sidebar-group-route';
import { registerSidebarItemGroupHandlers } from '../../ipc/sidebar-item-groups';
import * as registerModule from '../../ipc/register';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';

/**
 * Desktop IPC and route suite for `sidebar-item-groups:list` ->
 * `core.sidebar.group.list` (CAN-9905): pins macOS, Linux and Windows routing,
 * legacy Cowork id translation, paired-window fallback (CAN-8398),
 * deadline/outage/permission fallback, and direct propagation of typed domain
 * refusals without redundant disk I/O.
 */
export function registerDaemonSidebarGroupListRouteSuite(): void {
  describe('sidebar-item-groups:list routes to core.sidebar.group.list (CAN-9905)', () => {
    const sampleGroups: SidebarItemGroup[] = [
      {
        id: 'grp-1',
        name: 'Alpha',
        color: 'categorical-1',
        collapsed: false,
        memberIds: ['wt-1'],
      },
    ];
    const fallbackGroups: SidebarItemGroup[] = [
      {
        id: 'grp-local',
        name: 'Local Fallback',
        color: 'neutral',
        collapsed: false,
        memberIds: ['wt-local'],
      },
    ];

    let platformSpy: jest.SpyInstance<PlatformOperatingSystem, []>;
    let daemonSpy: jest.SpyInstance;
    let bridgeSpy: jest.SpyInstance;
    let goneBridgeSpy: jest.SpyInstance;
    let pendingPrefSpy: jest.SpyInstance;
    let recentlyRemovedSpy: jest.SpyInstance;
    let serviceListSpy: jest.SpyInstance;
    let migrationSpy: jest.SpyInstance;
    let ipcListHandler:
      | ((
          event: { readonly sender: { readonly id: number } },
          scope: SidebarItemGroupScope,
        ) => Promise<SidebarItemGroup[]>)
      | undefined;

    beforeEach(() => {
      platformSpy = jest
        .spyOn(corePlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue('darwin');
      daemonSpy = jest.spyOn(worktreeAccess, 'onDaemonShared');
      bridgeSpy = jest
        .spyOn(bridgeWindow, 'isRemoteBridgeSender')
        .mockReturnValue(false);
      goneBridgeSpy = jest
        .spyOn(bridgeWindow, 'listGoneRemoteBridgeIds')
        .mockReturnValue([]);
      pendingPrefSpy = jest
        .spyOn(
          preferencesStore,
          'hasPendingGroupChildBranchesPreferenceOverrideReadOnly',
        )
        .mockResolvedValue(false);
      recentlyRemovedSpy = jest
        .spyOn(workspacePersistence, 'hasRecentlyRemovedWorktrees')
        .mockReturnValue(false);
      serviceListSpy = jest
        .spyOn(sidebarItemGroupsServiceModule.sidebarItemGroupsService, 'list')
        .mockResolvedValue(fallbackGroups);
      migrationSpy = jest
        .spyOn(coworkMigrationMap, 'resolveCoworkWorkspaceId')
        .mockImplementation((id) => id);

      ipcListHandler = undefined;
      const registerSpy = jest
        .spyOn(registerModule, 'registerIpcHandler')
        .mockImplementation((channel, handler) => {
          if (channel === IPC_CHANNELS.sidebarItemGroupsList) {
            ipcListHandler = (event, scope): Promise<SidebarItemGroup[]> =>
              Promise.resolve(
                Reflect.apply(handler, undefined, [event, scope]),
              );
          }
        });
      registerSidebarItemGroupHandlers();
      registerSpy.mockRestore();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('enables darwin, linux and win32 in DAEMON_SIDEBAR_GROUP_LIST_PLATFORMS', () => {
      expect(DAEMON_SIDEBAR_GROUP_LIST_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    describe.each<PlatformOperatingSystem>(['darwin', 'linux', 'win32'])(
      'on %s',
      (os) => {
        beforeEach(() => {
          platformSpy.mockReturnValue(os);
        });

        it('routes local window workspace and appAdvisor scopes to core.sidebar.group.list with a deadline', async () => {
          const query = jest.fn<
            Promise<{ groups: SidebarItemGroup[] }>,
            [
              string,
              unknown,
              { signal: AbortSignal; metadata: { deadlineAt: string } },
            ]
          >(() => Promise.resolve({ groups: sampleGroups }));
          daemonSpy.mockImplementation(
            (
              _op: string,
              send: (session: { query: typeof query }) => Promise<unknown>,
            ) => send({ query }),
          );

          // Legacy Cowork id translates to canonical workspaceId on the wire.
          migrationSpy.mockReturnValueOnce('canonical-cw');
          if (!ipcListHandler)
            throw new Error('IPC handler was not registered');
          const result = await ipcListHandler(
            { sender: { id: 1 } },
            { workspaceLocalId: 'legacy-cw' },
          );
          expect(result).toEqual(sampleGroups);
          expect(serviceListSpy).not.toHaveBeenCalled();
          expect(daemonSpy).toHaveBeenCalledWith(
            'core.sidebar.group.list',
            expect.any(Function),
          );
          expect(query).toHaveBeenCalledTimes(1);
          const [method, params, options] = query.mock.calls[0] ?? [];
          expect(method).toBe('core.sidebar.group.list');
          expect(params).toEqual({ scope: { workspaceId: 'canonical-cw' } });
          expect(options?.signal).toBeInstanceOf(AbortSignal);
          expect(
            Date.parse(options?.metadata.deadlineAt ?? ''),
          ).toBeGreaterThan(Date.now());

          // Default Bot scope routes with { appAdvisor: true }.
          query.mockClear();
          const advisorResult = await ipcListHandler(
            { sender: { id: 1 } },
            { appAdvisor: true },
          );
          expect(advisorResult).toEqual(sampleGroups);
          expect(query).toHaveBeenCalledTimes(1);
          const [advisorMethod, advisorParams, advisorOptions] =
            query.mock.calls[0] ?? [];
          expect(advisorMethod).toBe('core.sidebar.group.list');
          expect(advisorParams).toEqual({ scope: { appAdvisor: true } });
          expect(advisorOptions?.signal).toBeInstanceOf(AbortSignal);
        });

        it('keeps paired and torn-down remote windows on main read (CAN-8398)', async () => {
          bridgeSpy.mockReturnValueOnce(true);
          daemonSpy.mockResolvedValue({ groups: sampleGroups });
          if (!ipcListHandler)
            throw new Error('IPC handler was not registered');
          await expect(
            ipcListHandler(
              { sender: { id: 99 } },
              { workspaceLocalId: 'proj-1' },
            ),
          ).resolves.toEqual(fallbackGroups);
          expect(daemonSpy).not.toHaveBeenCalled();
          expect(serviceListSpy).toHaveBeenCalledTimes(1);
          const firstCall = serviceListSpy.mock.calls[0] as
            | [
                SidebarItemGroupScope,
                {
                  readonly signal?: AbortSignal;
                  readonly paired?: boolean;
                }?,
              ]
            | undefined;
          expect(firstCall?.[0]).toEqual({ workspaceLocalId: 'proj-1' });
          expect(firstCall?.[1]?.signal).toBeInstanceOf(AbortSignal);
          // Paired reads refuse a failed startup handoff instead of reading disk.
          expect(firstCall?.[1]?.paired).toBe(true);

          // A remote bridge torn down after the call was queued stays off daemon.
          serviceListSpy.mockClear();
          goneBridgeSpy.mockReturnValueOnce([101]);
          await expect(
            ipcListHandler(
              { sender: { id: 101 } },
              { workspaceLocalId: 'proj-1' },
            ),
          ).resolves.toEqual(fallbackGroups);
          expect(daemonSpy).not.toHaveBeenCalled();
          expect(serviceListSpy).toHaveBeenCalledTimes(1);
          const goneCall = serviceListSpy.mock.calls[0] as
            | [SidebarItemGroupScope, { readonly paired?: boolean }?]
            | undefined;
          expect(goneCall?.[1]?.paired).toBe(true);
        });

        it.each([
          ['unreachable / unadvertised daemon', 'null'],
          ['attached non-proven peer (permission_denied)', 'permission'],
          ['stalled daemon past deadline', 'timeout'],
          ['malformed daemon payload', 'malformed'],
          [
            'plain unavailable (preferences recovery unavailable)',
            'plainUnavailable',
          ],
          ['malformed readOnlyScope with wrong error kind', 'malformedKind'],
          ['pending local preference outbox override', 'pendingPref'],
          [
            'stalled local preference outbox check past deadline',
            'stalledPref',
          ],
          ['pending local worktree removal tombstone', 'recentRemoval'],
        ] as const)(
          'falls back cleanly to main read on %s',
          async (_label, mode) => {
            const originalMs = SIDEBAR_GROUP_LIST_DEADLINE.ms;
            let observedPrefSignal: AbortSignal | undefined;
            if (mode === 'null') daemonSpy.mockResolvedValue(null);
            if (mode === 'permission') {
              daemonSpy.mockRejectedValue(
                new CanopyOperationError({
                  kind: 'permission_denied',
                  message: 'Missing grant',
                  retry: { kind: 'never' },
                }),
              );
            }
            if (mode === 'timeout') {
              SIDEBAR_GROUP_LIST_DEADLINE.ms = 5;
              daemonSpy.mockReturnValue(new Promise<never>(() => undefined));
            }
            if (mode === 'malformed') {
              daemonSpy.mockResolvedValue({ groups: [{ id: 'bad-id' }] });
            }
            if (mode === 'plainUnavailable') {
              daemonSpy.mockRejectedValue(
                new CanopyOperationError({
                  kind: 'unavailable',
                  message: 'Grouping preference is unavailable',
                  retry: { kind: 'same_request' },
                }),
              );
            }
            if (mode === 'malformedKind') {
              daemonSpy.mockRejectedValue(
                new CanopyOperationError({
                  kind: 'unavailable',
                  code: 'core.sidebar.readOnlyScope',
                  message: 'Wrong kind for readOnlyScope',
                  retry: { kind: 'never' },
                }),
              );
            }
            if (mode === 'pendingPref') {
              pendingPrefSpy.mockResolvedValueOnce(true);
            }
            if (mode === 'stalledPref') {
              SIDEBAR_GROUP_LIST_DEADLINE.ms = 5;
              pendingPrefSpy.mockImplementationOnce((signal?: AbortSignal) => {
                observedPrefSignal = signal;
                return new Promise<boolean>(() => undefined);
              });
            }
            if (mode === 'recentRemoval') {
              recentlyRemovedSpy.mockReturnValueOnce(true);
            }
            try {
              if (!ipcListHandler)
                throw new Error('IPC handler was not registered');
              await expect(
                ipcListHandler(
                  { sender: { id: 1 } },
                  { workspaceLocalId: 'proj-1' },
                ),
              ).resolves.toEqual(fallbackGroups);
              expect(serviceListSpy).toHaveBeenCalledTimes(1);
              if (
                mode === 'pendingPref' ||
                mode === 'stalledPref' ||
                mode === 'recentRemoval'
              ) {
                expect(daemonSpy).not.toHaveBeenCalled();
              }
              if (mode === 'stalledPref') {
                expect(observedPrefSignal).toBeInstanceOf(AbortSignal);
                expect(observedPrefSignal?.aborted).toBe(true);
              }
            } finally {
              SIDEBAR_GROUP_LIST_DEADLINE.ms = originalMs;
            }
          },
        );

        it('propagates definite daemon refusals directly without falling back', async () => {
          if (!ipcListHandler)
            throw new Error('IPC handler was not registered');

          daemonSpy.mockRejectedValueOnce(
            new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.sidebar.unsupportedVersion',
              message: 'Unsupported sidebar item groups version: 99',
              details: { version: 99 },
              retry: { kind: 'never' },
            }),
          );
          const versionError: unknown = await ipcListHandler(
            { sender: { id: 1 } },
            { workspaceLocalId: 'proj-1' },
          ).catch((error: unknown) => error);
          expect(versionError).toBeInstanceOf(
            sidebarItemGroupsLib.SidebarItemGroupsVersionError,
          );
          expect(readIpcOperationFailure(versionError)).toEqual({
            status: 'failed_precondition',
            code: 'core.sidebar.unsupportedVersion',
            retry: { kind: 'never' },
          });
          const versionRejection = toIpcRejection(
            IPC_CHANNELS.sidebarItemGroupsList,
            versionError,
          );
          expect(
            decodeIpcAppError(
              `Error invoking remote method '${IPC_CHANNELS.sidebarItemGroupsList}': ${String(versionRejection)}`,
            )?.operationFailure,
          ).toEqual({
            status: 'failed_precondition',
            code: 'core.sidebar.unsupportedVersion',
            retry: { kind: 'never' },
          });
          expect(serviceListSpy).not.toHaveBeenCalled();

          // A recognized unsupportedVersion refusal without details still
          // propagates the original refusal instead of silently falling back.
          daemonSpy.mockRejectedValueOnce(
            new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.sidebar.unsupportedVersion',
              message: 'Unsupported sidebar item groups version',
              retry: { kind: 'never' },
            }),
          );
          const missingDetailsError: unknown = await ipcListHandler(
            { sender: { id: 1 } },
            { workspaceLocalId: 'proj-1' },
          ).catch((error: unknown) => error);
          expect(missingDetailsError).toMatchObject({
            payload: { code: 'core.sidebar.unsupportedVersion' },
          });
          expect(missingDetailsError).not.toBeInstanceOf(
            sidebarItemGroupsLib.SidebarItemGroupsVersionError,
          );
          expect(serviceListSpy).not.toHaveBeenCalled();

          // Supported version 1 in details does not fabricate a version error,
          // and still propagates the refusal without silent fallback.
          daemonSpy.mockRejectedValueOnce(
            new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.sidebar.unsupportedVersion',
              message: 'Unsupported version payload',
              details: { version: 1 },
              retry: { kind: 'never' },
            }),
          );
          const supportedVersionError: unknown = await ipcListHandler(
            { sender: { id: 1 } },
            { workspaceLocalId: 'proj-1' },
          ).catch((error: unknown) => error);
          expect(supportedVersionError).toMatchObject({
            payload: { code: 'core.sidebar.unsupportedVersion' },
          });
          expect(supportedVersionError).not.toBeInstanceOf(
            sidebarItemGroupsLib.SidebarItemGroupsVersionError,
          );
          expect(serviceListSpy).not.toHaveBeenCalled();

          daemonSpy.mockRejectedValueOnce(
            new CanopyOperationError({
              kind: 'unavailable',
              code: 'core.sidebar.workspaceUnavailable',
              message: 'Sidebar group project is unavailable',
              retry: { kind: 'same_request' },
            }),
          );
          const unavailableError: unknown = await ipcListHandler(
            { sender: { id: 1 } },
            { workspaceLocalId: 'proj-1' },
          ).catch((error: unknown) => error);
          expect(unavailableError).toBeInstanceOf(Error);
          expect(
            unavailableError instanceof Error ? unavailableError.message : '',
          ).toBe('Sidebar group project is unavailable');
          expect(readIpcOperationFailure(unavailableError)).toEqual({
            status: 'unavailable',
            code: 'core.sidebar.workspaceUnavailable',
            retry: { kind: 'same_request' },
          });
          const unavailableRejection = toIpcRejection(
            IPC_CHANNELS.sidebarItemGroupsList,
            unavailableError,
          );
          expect(
            decodeIpcAppError(
              `Error invoking remote method '${IPC_CHANNELS.sidebarItemGroupsList}': ${String(unavailableRejection)}`,
            )?.operationFailure,
          ).toEqual({
            status: 'unavailable',
            code: 'core.sidebar.workspaceUnavailable',
            retry: { kind: 'same_request' },
          });
          expect(serviceListSpy).not.toHaveBeenCalled();

          // Worktree unavailability preserves WorktreeUpdateRefusedError + IPC metadata.
          daemonSpy.mockRejectedValueOnce(
            new CanopyOperationError({
              kind: 'unavailable',
              code: 'core.sidebar.workspaceUnavailable',
              message: 'Worktree registry is unavailable',
              details: { reason: 'worktreesUnavailable' },
              retry: { kind: 'same_request' },
            }),
          );
          const worktreeUnavailableError: unknown = await ipcListHandler(
            { sender: { id: 1 } },
            { workspaceLocalId: 'proj-1' },
          ).catch((error: unknown) => error);
          expect(worktreeUnavailableError).toBeInstanceOf(
            WorktreeUpdateRefusedError,
          );
          expect(readIpcOperationFailure(worktreeUnavailableError)).toEqual({
            status: 'unavailable',
            code: 'core.sidebar.workspaceUnavailable',
            retry: { kind: 'same_request' },
          });
          expect(serviceListSpy).not.toHaveBeenCalled();

          // Oversized sidecar refusal is terminal (no uncapped fallback to main).
          daemonSpy.mockRejectedValueOnce(
            new CanopyOperationError({
              kind: 'resource_exhausted',
              code: 'core.sidebar.workspaceUnavailable',
              message: 'Sidebar item groups file exceeds 16 bytes.',
              details: { reason: 'fileTooLarge', maxBytes: 16 },
              retry: { kind: 'never' },
            }),
          );
          const tooLargeError: unknown = await ipcListHandler(
            { sender: { id: 1 } },
            { workspaceLocalId: 'proj-1' },
          ).catch((error: unknown) => error);
          expect(tooLargeError).toBeInstanceOf(
            sidebarItemGroupsLib.SidebarItemGroupsFileTooLargeError,
          );
          expect(readIpcOperationFailure(tooLargeError)).toEqual({
            status: 'resource_exhausted',
            code: 'core.sidebar.workspaceUnavailable',
            retry: { kind: 'never' },
          });
          expect(serviceListSpy).not.toHaveBeenCalled();

          daemonSpy.mockRejectedValueOnce(
            new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.sidebar.readOnlyScope',
              message: 'Read-only scope',
              retry: { kind: 'never' },
            }),
          );
          await expect(
            ipcListHandler(
              { sender: { id: 1 } },
              { workspaceLocalId: 'proj-1' },
            ),
          ).rejects.toMatchObject({
            payload: { code: 'core.sidebar.readOnlyScope' },
          });
          expect(serviceListSpy).not.toHaveBeenCalled();
        });

        it('rejects read-only viewer scope before contacting the daemon', async () => {
          await expect(
            listSidebarItemGroupsOnDaemon({
              workspaceLocalId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
            }),
          ).rejects.toThrow();
          expect(daemonSpy).not.toHaveBeenCalled();
        });
      },
    );

    it('bounds stalled local fallback reads with a finite deadline and aborts the signal', async () => {
      const originalMs = SIDEBAR_GROUP_LIST_DEADLINE.ms;
      SIDEBAR_GROUP_LIST_DEADLINE.ms = 10;
      let observedSignal: AbortSignal | undefined;
      try {
        await expect(
          withSidebarGroupListFallbackDeadline((signal) => {
            observedSignal = signal;
            return new Promise<SidebarItemGroup[]>(() => undefined);
          }),
        ).rejects.toThrow('Sidebar item group list timed out.');
        expect(observedSignal?.aborted).toBe(true);
      } finally {
        SIDEBAR_GROUP_LIST_DEADLINE.ms = originalMs;
      }
    });

    it('reads recoverable preferences and queued outbox overrides strictly read-only without writing files', async () => {
      serviceListSpy.mockRestore();
      pendingPrefSpy.mockRestore();
      const tempRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'canopy-sidebar-fallback-ro-')),
      );
      const originalDataDir = process.env.CANOPY_DATA_DIR;
      try {
        process.env.CANOPY_DATA_DIR = tempRoot;
        const wsId = 'ro-code';
        const wsDir = join(tempRoot, 'workspaces', wsId);
        await mkdir(wsDir, { recursive: true });
        const wtBase = randomUUID();
        const wtChild = randomUUID();
        await writeFile(
          join(wsDir, 'workspace.json'),
          JSON.stringify({
            version: 1,
            id: wsId,
            name: 'RO Code',
            type: 'single-repo',
            color: 'neutral',
            createdAt: '2026-12-01T00:00:00.000Z',
            itemSortMode: 'manual',
          }),
          'utf8',
        );
        await writeFile(
          join(wsDir, 'worktrees.json'),
          JSON.stringify({
            version: 2,
            worktrees: [
              {
                uuid: wtBase,
                displayName: 'base',
                branchName: 'feat/base',
                createdAt: '2026-12-01T00:00:00.000Z',
              },
              {
                uuid: wtChild,
                displayName: 'child',
                branchName: 'feat/child',
                trackedBaseBranch: 'feat/base',
                createdAt: '2026-12-01T00:01:00.000Z',
              },
            ],
          }),
          'utf8',
        );
        await writeFile(
          join(wsDir, 'sidebar-item-groups.json'),
          JSON.stringify({
            version: 1,
            groups: [
              {
                id: 'grp-ro',
                name: 'RO Group',
                color: 'categorical-1',
                collapsed: false,
                memberIds: [wtBase, wtChild],
              },
            ],
          }),
          'utf8',
        );
        // Corrupt primary preferences + valid last-good with grouping enabled,
        // and NO client-preferences.json on disk.
        const corruptPrefs = '{corrupt-preferences';
        await writeFile(
          join(tempRoot, 'preferences.json'),
          corruptPrefs,
          'utf8',
        );
        await writeFile(
          join(tempRoot, 'preferences.last-good.json'),
          JSON.stringify({
            version: 1,
            preferences: { groupChildBranchesWithBase: true },
          }),
          'utf8',
        );

        jest.spyOn(pathsModule, 'getDataDir').mockReturnValue(tempRoot);
        jest
          .spyOn(pathsModule, 'getWorkspacesRootDir')
          .mockReturnValue(join(tempRoot, 'workspaces'));
        jest
          .spyOn(pathsModule, 'getPreferencesFilePath')
          .mockReturnValue(join(tempRoot, 'preferences.json'));
        jest
          .spyOn(pathsModule, 'getWorkspaceConfigPath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'workspace.json'),
          );
        jest
          .spyOn(pathsModule, 'getWorkspaceWorktreesFilePath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'worktrees.json'),
          );
        jest
          .spyOn(pathsModule, 'getSidebarItemGroupsFilePath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'sidebar-item-groups.json'),
          );

        const beforeEntries = (await readdir(tempRoot)).sort();
        const groupsWithLastGood =
          await sidebarItemGroupsServiceModule.sidebarItemGroupsService.list({
            workspaceLocalId: wsId,
          });
        // Last-good has groupChildBranchesWithBase: true -> stack child excluded.
        expect(groupsWithLastGood[0]?.memberIds).toEqual([wtBase]);
        // Strictly read-only: no client-preferences.json, no backup, primary untouched.
        expect((await readdir(tempRoot)).sort()).toEqual(beforeEntries);
        expect(await readFile(join(tempRoot, 'preferences.json'), 'utf8')).toBe(
          corruptPrefs,
        );

        // Now queue a local outbox override setting groupChildBranchesWithBase: false.
        await writeFile(
          join(tempRoot, 'preference-outbox.json'),
          JSON.stringify({
            version: 1,
            producer: 'electron_main',
            revocations: [],
            entries: [
              {
                route: 'caller',
                patch: { groupChildBranchesWithBase: false },
              },
            ],
          }),
          'utf8',
        );
        expect(
          await preferencesStore.hasPendingGroupChildBranchesPreferenceOverrideReadOnly(),
        ).toBe(true);
        const groupsWithOutbox =
          await sidebarItemGroupsServiceModule.sidebarItemGroupsService.list({
            workspaceLocalId: wsId,
          });
        // Queued override disables branch grouping -> stack child is eligible.
        expect(groupsWithOutbox[0]?.memberIds).toEqual([wtBase, wtChild]);

        // An outbox entry whose replay base does not match stored preferences
        // is ignored by the outbox owner's replay rules.
        await writeFile(
          join(tempRoot, PREFERENCE_OUTBOX_FILE_NAME),
          JSON.stringify({
            version: 1,
            producer: 'electron_main',
            revocations: [],
            entries: [
              {
                route: 'caller',
                base: { groupChildBranchesWithBase: false },
                patch: { groupChildBranchesWithBase: false },
              },
            ],
          }),
          'utf8',
        );
        expect(
          await preferencesStore.hasPendingGroupChildBranchesPreferenceOverrideReadOnly(),
        ).toBe(false);
        const groupsWithRejectedBase =
          await sidebarItemGroupsServiceModule.sidebarItemGroupsService.list({
            workspaceLocalId: wsId,
          });
        expect(groupsWithRejectedBase[0]?.memberIds).toEqual([wtBase]);
      } finally {
        preferencesStore.resetPreferencesLoadErrorForTests();
        if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = originalDataDir;
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it('uses the outbox owner in-memory state instead of replaying a stale on-disk entry after drain write failure', async () => {
      const tempRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'canopy-sidebar-outbox-stale-')),
      );
      try {
        const prefsPath = join(tempRoot, 'preferences.json');
        await writeFile(
          prefsPath,
          JSON.stringify({
            version: 2,
            preferences: { groupChildBranchesWithBase: true },
          }),
          'utf8',
        );
        await writeFile(
          join(tempRoot, PREFERENCE_OUTBOX_FILE_NAME),
          JSON.stringify({
            version: 1,
            producer: 'electron_main',
            revocations: [],
            entries: [
              {
                route: 'caller',
                patch: { groupChildBranchesWithBase: false },
              },
            ],
          }),
          'utf8',
        );
        const store = new PreferenceOutboxStore(() => tempRoot);
        // Simulate a failed outbox file write when draining settles in memory,
        // leaving the stale `false` entry on disk.
        jest
          .spyOn(store, 'write')
          .mockRejectedValue(new Error('Simulated outbox write failure'));
        let daemonDoc = DESKTOP_PREFERENCES_CODEC.normalize(
          { groupChildBranchesWithBase: true },
          'persisted',
        );
        const stubClient: DaemonPreferencesClient<DomainPreferencesData> = {
          read: () => Promise.resolve(daemonDoc),
          readAuthority: () =>
            Promise.resolve({ authority: 'ok', preferences: daemonDoc }),
          readStoredPayload: () => Promise.resolve({ kind: 'missing' }),
          hasPersistedState: () => Promise.resolve(true),
          update: async (updater) => {
            const patch = await updater(daemonDoc, {
              persisted: true,
              generation: 1,
              lastEnablementAwareGeneration: null,
              enablementChainSinceGeneration: null,
            });
            const previous = daemonDoc;
            if (patch) {
              daemonDoc = DESKTOP_PREFERENCES_CODEC.normalize(
                { ...daemonDoc, ...patch },
                'persisted',
              );
            }
            return { previous, next: daemonDoc };
          },
          stampGeneration: () => Promise.resolve('present'),
          runSerialized: (operation) =>
            operation(
              () =>
                Promise.resolve({ authority: 'ok', preferences: daemonDoc }),
              () => Promise.resolve(daemonDoc),
              () => Promise.resolve(true),
            ),
          flush: () => Promise.resolve(),
          idle: () => Promise.resolve(),
          refresh: () => Promise.resolve(),
          isRecoveryLatched: () => false,
          holdsSaves: () => false,
          isLive: () => true,
          acknowledged: () => daemonDoc,
          peekLoadError: () => null,
          acknowledgeLoadError: () => undefined,
          migrationTimestamp: () => new Date(0).toISOString(),
          resetForTests: () => undefined,
          readLegacyClientLocal: () => Promise.resolve({ kind: 'missing' }),
          readStoredProductAnalyticsChoice: () => Promise.resolve('allowed'),
          hasPendingOverlay: () => Promise.resolve(false),
          isDaemonOwned: () => true,
          dispose: () => undefined,
        };
        const port = createPreferenceOutboxPort({
          store,
          codec: DESKTOP_PREFERENCES_CODEC,
          usageDataKeys: USAGE_DATA_KEYS,
          readProjection: (signal) =>
            readPreferencesProjection(
              {
                document: prefsPath,
                lastGood: join(tempRoot, 'preferences.last-good.json'),
                usageDataDenials: join(
                  tempRoot,
                  'preferences.json.usage-data-denied.json',
                ),
              },
              USAGE_DATA_KEYS,
              signal,
            ),
          warn: () => undefined,
          log: { error: () => undefined },
          createClient: () => stubClient,
        });
        try {
          // Before load, read-only projection sees the queued on-disk override.
          const beforeDrain = await port.projectReadOnly();
          expect(beforeDrain.base.groupChildBranchesWithBase).toBe(true);
          expect(beforeDrain.projected.groupChildBranchesWithBase).toBe(false);

          // Drain settles the entry in memory even though `store.write` fails
          // and leaves the old `preference-outbox.json` on disk.
          await port.drain();
          expect(port.pending()).toBe(0);

          // Read-only projection uses the owner's settled in-memory state and
          // does NOT replay the stale leftover `false` entry from disk.
          const afterDrain = await port.projectReadOnly();
          expect(afterDrain.base.groupChildBranchesWithBase).toBe(true);
          expect(afterDrain.projected.groupChildBranchesWithBase).toBe(true);
        } finally {
          port.dispose();
        }
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it('keeps routing to core-daemon after an ordinary completed worktree removal while preserving stale-save tombstones', async () => {
      const tempRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'canopy-sidebar-removed-wt-')),
      );
      const originalDataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = tempRoot;
      recentlyRemovedSpy.mockRestore();
      try {
        const wsId = `code-remove-${randomUUID().slice(0, 8)}`;
        const wsDir = join(tempRoot, 'workspaces', wsId);
        await mkdir(wsDir, { recursive: true });
        await writeFile(
          join(wsDir, 'workspace.json'),
          JSON.stringify({
            version: 1,
            id: wsId,
            name: 'Remove Test',
            type: 'single-repo',
            repos: [],
            createdAt: '2026-01-01T00:00:00.000Z',
          }),
          'utf8',
        );
        const keptId = randomUUID();
        const removedId = randomUUID();
        const createdAt = '2026-01-01T00:00:00.000Z';
        await writeFile(
          join(wsDir, 'worktrees.json'),
          JSON.stringify({
            version: 2,
            worktrees: [
              {
                uuid: keptId,
                displayName: 'kept',
                branchName: 'main',
                createdAt,
              },
              {
                uuid: removedId,
                displayName: 'removed',
                branchName: 'feature',
                createdAt,
              },
            ],
          }),
          'utf8',
        );
        jest.spyOn(pathsModule, 'getDataDir').mockReturnValue(tempRoot);
        jest
          .spyOn(pathsModule, 'getWorkspacesRootDir')
          .mockReturnValue(join(tempRoot, 'workspaces'));
        jest
          .spyOn(pathsModule, 'getWorkspaceConfigPath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'workspace.json'),
          );
        jest
          .spyOn(pathsModule, 'getWorkspaceWorktreesFilePath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'worktrees.json'),
          );

        const removed = await workspacePersistence.removeWorkspaceWorktrees(
          wsId,
          (wt) => wt.uuid === removedId,
        );
        expect(removed.map((wt) => wt.uuid)).toEqual([removedId]);
        // Process-lifetime tombstone still blocks stale renderer saves.
        expect(
          workspacePersistence.isWorkspaceWorktreeRecentlyRemoved(
            wsId,
            removedId,
            createdAt,
          ),
        ).toBe(true);
        // Completed canonical removal does NOT disable daemon listing.
        expect(workspacePersistence.hasRecentlyRemovedWorktrees(wsId)).toBe(
          false,
        );

        const query = jest.fn(() => Promise.resolve({ groups: sampleGroups }));
        daemonSpy.mockImplementation(
          (
            _op: string,
            send: (session: { query: typeof query }) => Promise<unknown>,
          ) => send({ query }),
        );
        if (!ipcListHandler) throw new Error('IPC handler was not registered');
        await expect(
          ipcListHandler({ sender: { id: 1 } }, { workspaceLocalId: wsId }),
        ).resolves.toEqual(sampleGroups);
        expect(query).toHaveBeenCalledTimes(1);
        expect(serviceListSpy).not.toHaveBeenCalled();

        // An uncommitted tombstone (outside a committed list removal) bypasses
        // daemon listing until cleared by an applied list write.
        workspacePersistence.markWorkspaceWorktreeRecentlyRemoved(
          wsId,
          keptId,
          createdAt,
        );
        expect(workspacePersistence.hasRecentlyRemovedWorktrees(wsId)).toBe(
          true,
        );
        query.mockClear();
        await expect(
          ipcListHandler({ sender: { id: 1 } }, { workspaceLocalId: wsId }),
        ).resolves.toEqual(fallbackGroups);
        expect(query).not.toHaveBeenCalled();
        expect(serviceListSpy).toHaveBeenCalledTimes(1);

        // A cleanup-only removal (no predicate match, but strips the already-
        // tombstoned row when committing) prunes the uncommitted bypass marker.
        const cleanupRemoved =
          await workspacePersistence.removeWorkspaceWorktrees(
            wsId,
            () => false,
          );
        expect(cleanupRemoved).toEqual([]);
        expect(workspacePersistence.hasRecentlyRemovedWorktrees(wsId)).toBe(
          false,
        );

        // If an outer W5 commit scope aborts/refuses, the uncommitted tombstone
        // is NOT pruned prematurely.
        const thirdId = randomUUID();
        await workspacePersistence.restoreWorkspaceWorktrees(wsId, [
          {
            uuid: thirdId,
            displayName: 'third',
            branchName: 'third',
            createdAt,
          },
        ]);
        workspacePersistence.markWorkspaceWorktreeRecentlyRemoved(
          wsId,
          thirdId,
          createdAt,
        );
        expect(workspacePersistence.hasRecentlyRemovedWorktrees(wsId)).toBe(
          true,
        );
        const captureDiskFiles: W5RecordPortTransport['capture'] = async (
          request,
        ) => ({
          files: await Promise.all(
            request.files.map(async (file) => {
              if (file.kind === 'manifest') {
                const raw = await readFile(
                  join(
                    tempRoot,
                    'workspaces',
                    file.workspaceId,
                    'workspace.json',
                  ),
                  'utf8',
                ).catch(() => null);
                return raw === null
                  ? {
                      kind: 'manifest' as const,
                      workspaceId: file.workspaceId,
                      state: 'absent' as const,
                    }
                  : {
                      kind: 'manifest' as const,
                      workspaceId: file.workspaceId,
                      state: 'present' as const,
                      base64: Buffer.from(raw, 'utf8').toString('base64'),
                    };
              }
              if (file.kind === 'worktrees') {
                const raw = await readFile(
                  join(
                    tempRoot,
                    'workspaces',
                    file.workspaceId,
                    'worktrees.json',
                  ),
                  'utf8',
                ).catch(() => null);
                return raw === null
                  ? {
                      kind: 'worktrees' as const,
                      workspaceId: file.workspaceId,
                      state: 'absent' as const,
                    }
                  : {
                      kind: 'worktrees' as const,
                      workspaceId: file.workspaceId,
                      state: 'present' as const,
                      base64: Buffer.from(raw, 'utf8').toString('base64'),
                    };
              }
              return { kind: file.kind, state: 'absent' as const };
            }),
          ),
          discovery: 'not-requested',
          log: {
            logId: '00000000-0000-0000-0000-000000000001',
            commitId: 1,
            retainedCommits: 0,
            unresolvedCommits: 0,
            schemaVersion: 1,
            revisions: {},
            files: [],
            chains: request.files.map((file) => ({
              file,
              decisions: 0,
              startsAbsent: false,
              discontinuities: 0,
            })),
            resourceRevisionEligibility: 'unproven',
          },
        });
        let refusedCommits = 0;
        const failingCommitStore = createW5DaemonRecordStore({
          root: join(tempRoot, 'workspaces'),
          transport: {
            capture: captureDiskFiles,
            recovery: () =>
              Promise.resolve({
                applied: [],
                recoveryRequired: [],
                recoveryRequiredDetails: [],
                interruptedReservations: 0,
                recoveryRequiredReservations: [],
              }),
            commit: () => {
              refusedCommits += 1;
              return Promise.reject(
                new W5CommitRefusedError('invalid-state', 'Outer refused', {
                  reason: 'outer-refused',
                }),
              );
            },
            lookupReceipt: () => Promise.resolve({ status: 'none' }),
            listReservations: () => Promise.resolve({ reservations: [] }),
            reserve: () => Promise.resolve(),
            updateReservationDiagnostics: () => Promise.resolve(),
            releaseReservation: () => Promise.resolve(),
            markReservationRecoveryRequired: () => Promise.resolve(),
          },
        });
        const restoreFailingRetry =
          installW5DaemonRecordStoreForTests(failingCommitStore);
        try {
          await expect(
            withW5Commit(
              {
                operation: 'test.outer-refused-removal',
              },
              () =>
                workspacePersistence.removeWorkspaceWorktrees(
                  wsId,
                  () => false,
                ),
            ),
          ).rejects.toThrow(W5CommitRefusedError);
          expect(workspacePersistence.hasRecentlyRemovedWorktrees(wsId)).toBe(
            true,
          );

          // FU-14752-1: a restore the enclosing commit refuses keeps both
          // tombstones, through either restore path. The restored branch
          // differs from the list on disk (a committed row's name never
          // changes), so each restore stages a write to refuse.
          const thirdRow = {
            uuid: thirdId,
            displayName: 'third',
            branchName: 'third-restored',
            createdAt,
          };
          const expectThirdStillRemoved = (): void => {
            expect(
              workspacePersistence.isWorkspaceWorktreeRecentlyRemoved(
                wsId,
                thirdId,
                createdAt,
              ),
            ).toBe(true);
            expect(workspacePersistence.hasRecentlyRemovedWorktrees(wsId)).toBe(
              true,
            );
          };
          refusedCommits = 0;
          refusedCommits = 0;
          await expect(
            withW5Commit(
              {
                operation: 'test.outer-refused-restore',
              },
              () =>
                workspacePersistence.restoreWorkspaceWorktrees(wsId, [
                  thirdRow,
                ]),
            ),
          ).rejects.toThrow(W5CommitRefusedError);
          expect(refusedCommits).toBe(1);
          expectThirdStillRemoved();
          await expect(
            withW5Commit(
              {
                operation: 'test.outer-refused-update-restore',
              },
              () =>
                workspacePersistence.updateWorkspaceWorktrees(
                  wsId,
                  (rows) => [
                    ...rows.filter((row) => row.uuid !== thirdId),
                    thirdRow,
                  ],
                  { restoreWorktrees: [{ uuid: thirdId, createdAt }] },
                ),
            ),
          ).rejects.toThrow(W5CommitRefusedError);
          expect(refusedCommits).toBe(2);
          expectThirdStillRemoved();

          // A later write in the same scope keeps a staged restore instead of
          // dropping it as still removed; the refusal keeps the tombstone.
          let seenByLaterWrite: string[] = [];
          await expect(
            withW5Commit(
              { operation: 'test.restore-then-update' },
              async () => {
                await workspacePersistence.restoreWorkspaceWorktrees(wsId, [
                  thirdRow,
                ]);
                expect(
                  workspacePersistence.isWorkspaceWorktreeRecentlyRemoved(
                    wsId,
                    thirdId,
                    createdAt,
                  ),
                ).toBe(false);
                await workspacePersistence.updateWorkspaceWorktrees(
                  wsId,
                  (rows) => {
                    seenByLaterWrite = rows.map((row) => row.uuid);
                    return rows.map((row) =>
                      row.uuid === thirdId
                        ? { ...row, branchName: 'third-renamed' }
                        : row,
                    );
                  },
                );
              },
            ),
          ).rejects.toThrow(W5CommitRefusedError);
          expect(refusedCommits).toBe(3);
          expect(seenByLaterWrite).toContain(thirdId);
          expectThirdStillRemoved();
        } finally {
          __setDesktopW5FileStoreForTests(nodeW5FileStore);
          restoreFailingRetry();
        }

        // Once an ordinary committed write applies, the marker is pruned.
        await workspacePersistence.updateWorkspaceWorktrees(wsId, (rows) =>
          rows.filter((wt) => wt.uuid !== thirdId),
        );
        expect(workspacePersistence.hasRecentlyRemovedWorktrees(wsId)).toBe(
          false,
        );
      } finally {
        if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = originalDataDir;
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it('forwards the caller signal through the startup handoff store and never starts an aborted capture (FU-14752-2)', async () => {
      let resolveOutcome!: (store: W5CommitLogFileStore) => void;
      const outcome = new Promise<W5CommitLogFileStore>((resolve) => {
        resolveOutcome = resolve;
      });
      const innerCapture = jest.fn<
        Promise<never>,
        [W5CaptureRequest, AbortSignal?]
      >(() => Promise.reject(new Error('inner capture')));
      const handoff = createW5HandoffStore(outcome);
      const request: W5CaptureRequest = {
        files: [{ kind: 'worktrees', workspaceId: 'ws-handoff' }],
        discoverWorkspaces: false,
      };
      if (!handoff.capture) throw new Error('The handoff store has no capture');
      const capture = (
        captureRequest: W5CaptureRequest,
        signal?: AbortSignal,
      ): Promise<unknown> => {
        if (!handoff.capture)
          throw new Error('The handoff store has no capture');
        return handoff.capture(captureRequest, signal);
      };

      // Aborted while the handoff is pending: the daemon capture never starts.
      const aborted = new AbortController();
      const pending = capture(request, aborted.signal);
      aborted.abort();
      resolveOutcome({
        ...createW5DegradedStore(new W5DaemonHandoffError('cancelled')),
        capture: innerCapture,
      });
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(innerCapture).not.toHaveBeenCalled();

      // Once settled, the same signal reaches the daemon capture.
      const live = new AbortController();
      await expect(capture(request, live.signal)).rejects.toThrow(
        'inner capture',
      );
      expect(innerCapture).toHaveBeenCalledWith(request, live.signal);
    });

    it('refuses paired list reads after a failed startup handoff while local reads keep the files (FU-14752-3)', async () => {
      const tempRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'canopy-sidebar-handoff-degraded-')),
      );
      const originalDataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = tempRoot;
      serviceListSpy.mockRestore();
      pendingPrefSpy.mockRestore();
      recentlyRemovedSpy.mockRestore();
      try {
        const wsId = `code-degraded-${randomUUID().slice(0, 8)}`;
        const wsDir = join(tempRoot, 'workspaces', wsId);
        await mkdir(wsDir, { recursive: true });
        const wtId = randomUUID();
        await writeFile(
          join(wsDir, 'workspace.json'),
          JSON.stringify({
            version: 1,
            id: wsId,
            name: 'Degraded',
            type: 'single-repo',
            repos: [],
            createdAt: '2026-01-01T00:00:00.000Z',
          }),
          'utf8',
        );
        await writeFile(
          join(wsDir, 'worktrees.json'),
          JSON.stringify({
            version: 2,
            worktrees: [
              {
                uuid: wtId,
                displayName: 'degraded',
                branchName: 'main',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          }),
          'utf8',
        );
        jest.spyOn(pathsModule, 'getDataDir').mockReturnValue(tempRoot);
        jest
          .spyOn(pathsModule, 'getWorkspacesRootDir')
          .mockReturnValue(join(tempRoot, 'workspaces'));
        jest
          .spyOn(pathsModule, 'getPreferencesFilePath')
          .mockReturnValue(join(tempRoot, 'preferences.json'));
        jest
          .spyOn(pathsModule, 'getWorkspaceConfigPath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'workspace.json'),
          );
        jest
          .spyOn(pathsModule, 'getWorkspaceWorktreesFilePath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'worktrees.json'),
          );
        jest
          .spyOn(pathsModule, 'getSidebarItemGroupsFilePath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'sidebar-item-groups.json'),
          );
        await writeFile(
          pathsModule.getSidebarItemGroupsFilePath(wsId),
          JSON.stringify({
            version: 1,
            groups: [
              {
                id: 'grp-degraded',
                name: 'Degraded Group',
                color: 'categorical-1',
                collapsed: false,
                memberIds: [wtId],
              },
            ],
          }),
          'utf8',
        );
        const failedHandoff = Promise.reject(
          new W5DaemonHandoffError('daemon_unavailable'),
        );
        failedHandoff.catch(() => undefined);
        __setDesktopW5FileStoreForTests(createW5HandoffStore(failedHandoff));
        try {
          const { sidebarItemGroupsService } = sidebarItemGroupsServiceModule;
          await expect(
            sidebarItemGroupsService.list(
              { workspaceLocalId: wsId },
              { paired: true },
            ),
          ).rejects.toBeInstanceOf(WorktreeUpdateRefusedError);
          await expect(
            sidebarItemGroupsService.list({ workspaceLocalId: wsId }),
          ).resolves.toEqual([
            expect.objectContaining({
              id: 'grp-degraded',
              memberIds: [wtId],
            }),
          ]);

          // Main's capped read refuses an oversized sidecar with the same
          // typed payload the daemon route reconstructs.
          await writeFile(
            pathsModule.getSidebarItemGroupsFilePath(wsId),
            ' '.repeat(16 * 1024 * 1024 + 1),
            'utf8',
          );
          const tooLarge: unknown = await sidebarItemGroupsService
            .list({ workspaceLocalId: wsId })
            .catch((error: unknown) => error);
          expect(tooLarge).toBeInstanceOf(
            sidebarItemGroupsLib.SidebarItemGroupsFileTooLargeError,
          );
          expect(readIpcOperationFailure(tooLarge)).toEqual({
            status: 'resource_exhausted',
            code: 'core.sidebar.workspaceUnavailable',
            retry: { kind: 'never' },
          });
        } finally {
          __setDesktopW5FileStoreForTests(nodeW5FileStore);
        }
      } finally {
        if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = originalDataDir;
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it('uses W5 projection-only fallback after daemon handoff for Code and Cowork outages while preserving explicit authority refusals', async () => {
      const tempRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'canopy-sidebar-w5-outage-')),
      );
      const originalDataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = tempRoot;
      serviceListSpy.mockRestore();
      pendingPrefSpy.mockRestore();
      recentlyRemovedSpy.mockRestore();
      let captureOutcome:
        | 'unreachable'
        | 'stalled'
        | 'explicit-refusal'
        | 'live' = 'unreachable';
      let captureCalls = 0;
      let lastCaptureSignal: AbortSignal | undefined;
      const transport: W5RecordPortTransport = {
        capture: async (request, signal) => {
          captureCalls += 1;
          lastCaptureSignal = signal;
          if (captureOutcome === 'unreachable') {
            throw new W5AuthorityUnreachableError('refused', 'connect');
          }
          if (captureOutcome === 'stalled') {
            return new Promise<never>((_resolve, reject) => {
              signal?.addEventListener(
                'abort',
                () => {
                  const err = new Error('capture aborted');
                  err.name = 'AbortError';
                  reject(err);
                },
                { once: true },
              );
            });
          }
          if (captureOutcome === 'explicit-refusal') {
            throw new W5CommitRefusedError('invalid-state', 'Root changed', {
              capture: 'root-changed',
            });
          }
          const files = await Promise.all(
            request.files.map(async (file) => {
              if (file.kind === 'manifest') {
                const raw = await readFile(
                  join(
                    tempRoot,
                    'workspaces',
                    file.workspaceId,
                    'workspace.json',
                  ),
                  'utf8',
                ).catch(() => null);
                return raw === null
                  ? {
                      kind: 'manifest' as const,
                      workspaceId: file.workspaceId,
                      state: 'absent' as const,
                    }
                  : {
                      kind: 'manifest' as const,
                      workspaceId: file.workspaceId,
                      state: 'present' as const,
                      base64: Buffer.from(raw, 'utf8').toString('base64'),
                    };
              }
              if (file.kind === 'worktrees') {
                const raw = await readFile(
                  join(
                    tempRoot,
                    'workspaces',
                    file.workspaceId,
                    'worktrees.json',
                  ),
                  'utf8',
                ).catch(() => null);
                return raw === null
                  ? {
                      kind: 'worktrees' as const,
                      workspaceId: file.workspaceId,
                      state: 'absent' as const,
                    }
                  : {
                      kind: 'worktrees' as const,
                      workspaceId: file.workspaceId,
                      state: 'present' as const,
                      base64: Buffer.from(raw, 'utf8').toString('base64'),
                    };
              }
              return { kind: file.kind, state: 'absent' as const };
            }),
          );
          return {
            files,
            discovery: 'not-requested',
            log: {
              logId: '00000000-0000-0000-0000-000000000001',
              commitId: 1,
              retainedCommits: 0,
              unresolvedCommits: 0,
              schemaVersion: 1,
              revisions: {},
              files: [],
              chains: request.files.map((file) => ({
                file,
                decisions: 0,
                startsAbsent: false,
                discontinuities: 0,
              })),
              resourceRevisionEligibility: 'unproven',
            },
          };
        },
        recovery: () =>
          captureOutcome === 'unreachable'
            ? Promise.reject(
                new W5AuthorityUnreachableError('refused', 'connect'),
              )
            : Promise.resolve({
                applied: [],
                recoveryRequired: [],
                recoveryRequiredDetails: [],
                interruptedReservations: 0,
                recoveryRequiredReservations: [],
              }),
        commit: () =>
          Promise.reject(new W5AuthorityUnreachableError('refused', 'connect')),
        lookupReceipt: () =>
          Promise.reject(new W5AuthorityUnreachableError('refused', 'connect')),
        listReservations: () =>
          captureOutcome === 'unreachable'
            ? Promise.reject(
                new W5AuthorityUnreachableError('refused', 'connect'),
              )
            : Promise.resolve({ reservations: [] }),
        reserve: () =>
          Promise.reject(new W5AuthorityUnreachableError('refused', 'connect')),
        updateReservationDiagnostics: () =>
          Promise.reject(new W5AuthorityUnreachableError('refused', 'connect')),
        releaseReservation: () =>
          Promise.reject(new W5AuthorityUnreachableError('refused', 'connect')),
        markReservationRecoveryRequired: () =>
          Promise.reject(new W5AuthorityUnreachableError('refused', 'connect')),
      };
      const daemonRecordStore = createW5DaemonRecordStore({
        root: join(tempRoot, 'workspaces'),
        transport,
      });
      const restoreRetry =
        installW5DaemonRecordStoreForTests(daemonRecordStore);
      try {
        const codeWsId = `code-outage-${randomUUID().slice(0, 8)}`;
        const codeDir = join(tempRoot, 'workspaces', codeWsId);
        await mkdir(codeDir, { recursive: true });
        await writeFile(
          join(codeDir, 'workspace.json'),
          JSON.stringify({
            version: 1,
            id: codeWsId,
            name: 'Code Outage',
            type: 'single-repo',
            repos: [],
            createdAt: '2026-01-01T00:00:00.000Z',
          }),
          'utf8',
        );
        const wtId = randomUUID();
        await writeFile(
          join(codeDir, 'worktrees.json'),
          JSON.stringify({
            version: 2,
            worktrees: [
              {
                uuid: wtId,
                displayName: 'outage',
                branchName: 'main',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          }),
          'utf8',
        );
        jest.spyOn(pathsModule, 'getDataDir').mockReturnValue(tempRoot);
        jest
          .spyOn(pathsModule, 'getWorkspacesRootDir')
          .mockReturnValue(join(tempRoot, 'workspaces'));
        jest
          .spyOn(pathsModule, 'getPreferencesFilePath')
          .mockReturnValue(join(tempRoot, 'preferences.json'));
        jest
          .spyOn(pathsModule, 'getWorkspaceConfigPath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'workspace.json'),
          );
        jest
          .spyOn(pathsModule, 'getWorkspaceWorktreesFilePath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'worktrees.json'),
          );
        jest
          .spyOn(pathsModule, 'getWorkspaceWorkEntriesFilePath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'work-entries.json'),
          );
        jest
          .spyOn(pathsModule, 'getSidebarItemGroupsFilePath')
          .mockImplementation((id) =>
            join(tempRoot, 'workspaces', id, 'sidebar-item-groups.json'),
          );
        await writeFile(
          pathsModule.getSidebarItemGroupsFilePath(codeWsId),
          JSON.stringify({
            version: 1,
            groups: [
              {
                id: 'grp-code-outage',
                name: 'Code Group',
                color: 'categorical-1',
                collapsed: false,
                memberIds: [wtId],
              },
            ],
          }),
          'utf8',
        );

        const coworkWsId = `cowork-outage-${randomUUID().slice(0, 8)}`;
        const coworkDir = join(tempRoot, 'workspaces', coworkWsId);
        await mkdir(coworkDir, { recursive: true });
        await writeFile(
          join(coworkDir, 'workspace.json'),
          JSON.stringify({
            version: 1,
            id: coworkWsId,
            name: 'Cowork Outage',
            type: 'cowork',
            repos: [],
            createdAt: '2026-01-01T00:00:00.000Z',
          }),
          'utf8',
        );
        await writeFile(
          pathsModule.getWorkspaceWorkEntriesFilePath(coworkWsId),
          JSON.stringify({
            version: 1,
            entries: [
              {
                id: 'entry-outage-1',
                createdAt: '2026-01-01T00:00:00.000Z',
                title: 'Large Summary Entry',
                summary: { text: 'x'.repeat(2 * 1024 * 1024) },
              },
            ],
          }),
          'utf8',
        );
        await writeFile(
          pathsModule.getSidebarItemGroupsFilePath(coworkWsId),
          JSON.stringify({
            version: 1,
            groups: [
              {
                id: 'grp-cowork-outage',
                name: 'Cowork Group',
                color: 'categorical-2',
                collapsed: false,
                memberIds: ['entry-outage-1'],
              },
            ],
          }),
          'utf8',
        );

        daemonSpy.mockResolvedValue(null);
        if (!ipcListHandler) throw new Error('IPC handler was not registered');

        // Both Code and Cowork outage fallbacks succeed over disk projection
        // without needing the unreachable daemon.
        const codeGroups = await ipcListHandler(
          { sender: { id: 1 } },
          { workspaceLocalId: codeWsId },
        );
        expect(codeGroups).toEqual([
          {
            id: 'grp-code-outage',
            name: 'Code Group',
            color: 'categorical-1',
            collapsed: false,
            memberIds: [wtId],
          },
        ]);

        const coworkGroups = await ipcListHandler(
          { sender: { id: 1 } },
          { workspaceLocalId: coworkWsId },
        );
        expect(coworkGroups).toEqual([
          {
            id: 'grp-cowork-outage',
            name: 'Cowork Group',
            color: 'categorical-2',
            collapsed: false,
            memberIds: ['entry-outage-1'],
          },
        ]);

        // Paired remote windows remain fail-closed during W5 authority outages
        // (never receive stale disk projection).
        bridgeSpy.mockReturnValueOnce(true);
        await expect(
          ipcListHandler(
            { sender: { id: 77 } },
            { workspaceLocalId: coworkWsId },
          ),
        ).rejects.toThrow('Sidebar group project is unavailable');

        // A stalled post-handoff W5 capture is bounded by a shorter probe
        // budget so local fallback still switches to disk projection in time.
        const originalDeadlineMs = SIDEBAR_GROUP_LIST_DEADLINE.ms;
        SIDEBAR_GROUP_LIST_DEADLINE.ms = 120;
        try {
          captureOutcome = 'stalled';
          lastCaptureSignal = undefined;
          const stalledCodeGroups = await ipcListHandler(
            { sender: { id: 1 } },
            { workspaceLocalId: codeWsId },
          );
          expect(stalledCodeGroups).toEqual(codeGroups);
          expect((lastCaptureSignal as AbortSignal | undefined)?.aborted).toBe(
            true,
          );
        } finally {
          SIDEBAR_GROUP_LIST_DEADLINE.ms = originalDeadlineMs;
        }

        // With live W5 authority, a paired remote window streams the large
        // valid Work Entry registry and does NOT block behind an in-process
        // list writer lock.
        captureOutcome = 'live';
        let releaseWriterLock: (() => void) | undefined;
        let writerLockEntered: (() => void) | undefined;
        const lockReady = new Promise<void>((resolve) => {
          writerLockEntered = resolve;
        });
        const heldWriterLock = withW5RepositoryLock(
          {
            kind: 'list',
            path: pathsModule.getWorkspaceWorktreesFilePath(coworkWsId),
          },
          () =>
            new Promise<void>((resolve) => {
              releaseWriterLock = resolve;
              writerLockEntered?.();
            }),
        );
        try {
          await lockReady;
          bridgeSpy.mockReturnValueOnce(true);
          const pairedCoworkGroups = await ipcListHandler(
            { sender: { id: 77 } },
            { workspaceLocalId: coworkWsId },
          );
          expect(pairedCoworkGroups).toEqual(coworkGroups);
        } finally {
          releaseWriterLock?.();
          await heldWriterLock;
        }

        // Explicit authority refusals still fail closed instead of reading disk.
        captureOutcome = 'explicit-refusal';
        captureCalls = 0;
        await expect(
          ipcListHandler({ sender: { id: 1 } }, { workspaceLocalId: codeWsId }),
        ).rejects.toThrow('Sidebar group project is unavailable');
        await expect(
          ipcListHandler(
            { sender: { id: 1 } },
            { workspaceLocalId: coworkWsId },
          ),
        ).rejects.toThrow('Sidebar group project is unavailable');
        expect(captureCalls).toBe(2);

        // Synchronous overrun past the fallback deadline rejects before returning.
        SIDEBAR_GROUP_LIST_DEADLINE.ms = 5;
        let fakeNow = 1_000;
        const perfNowSpy = jest
          .spyOn(performance, 'now')
          .mockImplementation(() => fakeNow);
        try {
          await expect(
            withSidebarGroupListFallbackDeadline(() => {
              // Simulate synchronous work that exceeds the deadline before the
              // timeout callback can run on the event loop.
              fakeNow += 20;
              return Promise.resolve(sampleGroups);
            }),
          ).rejects.toThrow('Sidebar item group list timed out.');
        } finally {
          perfNowSpy.mockRestore();
          SIDEBAR_GROUP_LIST_DEADLINE.ms = originalDeadlineMs;
        }
      } finally {
        __setDesktopW5FileStoreForTests(nodeW5FileStore);
        restoreRetry();
        if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = originalDataDir;
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });
}
