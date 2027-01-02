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
import type { DomainPreferencesData } from '@canopy/core-runtime/node/preferences';
import { DESKTOP_PREFERENCES_CODEC } from '@canopy/core-runtime/node/preferences/domain';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5CaptureRequest } from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { W5AuthorityUnreachableError } from '@canopy/core-runtime/node/w5/file-store';
import type { W5RecordPortTransport } from '@canopy/core-runtime/node/w5/record-port/contract';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { decodeIpcAppError } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { IPC_CHANNELS, USAGE_DATA_KEYS } from '@canopy/desktop-shared/types';
import { CoreSidebarGroupListResultSchema } from '@canopy/protocol/canopy-core';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type {
  SidebarItemGroup,
  SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import * as registerModule from '../../ipc/register';
import { registerSidebarItemGroupHandlers } from '../../ipc/sidebar-item-groups';
import * as coworkMigrationMap from '../../lib/cowork-migration-map';
import * as pathsModule from '../../lib/paths';
import {
  createPreferenceOutboxPort,
  PREFERENCE_OUTBOX_FILE_NAME,
  PreferenceOutboxStore,
  readPreferencesProjection,
} from '../../lib/preference-outbox';
import * as preferencesStore from '../../lib/preferences-store';
import {
  __setDesktopW5FileStoreForTests,
  withW5Commit,
} from '../../lib/w5-commit-log-file-store';
import {
  createW5DaemonRecordStore,
  installW5DaemonRecordStoreForTests,
} from '../../lib/w5-daemon-record-store';
import { nodeW5FileStore } from '../../lib/w5-file-store';
import {
  createW5DegradedStore,
  createW5HandoffStore,
  W5DaemonHandoffError,
  w5HandoffStoreFailure,
} from '../../lib/w5-handoff-store';
import { withW5RepositoryLock } from '../../lib/w5-repository-locks';
import * as workspacePersistence from '../../lib/workspace-persistence';
import * as bridgeWindow from '../../remote-control/host/bridge-window';
import {
  SIDEBAR_GROUP_LIST_DEADLINE,
  withSidebarGroupListFallbackDeadline,
} from '../daemon-sidebar-group-route';
import * as worktreeAccess from '../electron-daemon-worktree-access';
import type { DaemonPreferencesClient } from '../preferences-daemon-client';

export function registerDaemonSidebarGroupListRouteSuite(): void {
  describe('sidebar groups', () => {
    const NOW = '2026-01-01T00:00:00.000Z';
    const PAIRED_WINDOW = 77;
    const CLOSED_PAIRED_WINDOW = 101;
    const DEADLINE_MS = SIDEBAR_GROUP_LIST_DEADLINE.ms;
    const previousDataDir = process.env.CANOPY_DATA_DIR;
    const group = (name: string, memberIds: string[]): SidebarItemGroup => ({
      id: `grp-${name}`,
      name,
      color: 'categorical-1',
      collapsed: false,
      memberIds,
    });
    const SERVED = [group('served', ['wt-1'])];
    let root: string;
    let daemon: jest.SpyInstance;
    let list: (
      scope: SidebarItemGroupScope | string,
      sender?: number,
    ) => Promise<SidebarItemGroup[]>;
    let restoreStore: (() => void) | undefined;

    const write = (path: string, value: unknown): Promise<void> =>
      writeFile(
        join(root, path),
        typeof value === 'string' ? value : JSON.stringify(value),
      );
    const queue = (entry: object): Promise<void> =>
      write(PREFERENCE_OUTBOX_FILE_NAME, {
        version: 1,
        producer: 'electron_main',
        revocations: [],
        entries: [{ route: 'caller', ...entry }],
      });

    async function project(
      type: 'single-repo' | 'cowork',
      members: string[],
      rows: object[] = members.map((uuid) => ({
        uuid,
        displayName: uuid,
        branchName: uuid,
        createdAt: NOW,
      })),
    ): Promise<{ id: string; groups: SidebarItemGroup[] }> {
      const id = `sidebar-${randomUUID()}`;
      const groups = [group('here', members)];
      await mkdir(join(root, 'workspaces', id), { recursive: true });
      await write(`workspaces/${id}/workspace.json`, {
        version: 1,
        id,
        name: 'Project',
        type,
        color: 'neutral',
        repos: [],
        createdAt: NOW,
        itemSortMode: 'manual',
      });
      await write(
        `workspaces/${id}/${type === 'cowork' ? 'work-entries' : 'worktrees'}.json`,
        type === 'cowork'
          ? { version: 1, entries: rows }
          : { version: 2, worktrees: rows },
      );
      await write(`workspaces/${id}/sidebar-item-groups.json`, {
        version: 1,
        groups,
      });
      return { id, groups };
    }

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'sidebar-groups-')));
      await mkdir(join(root, 'workspaces'));
      process.env.CANOPY_DATA_DIR = root;
      jest.spyOn(pathsModule, 'getDataDir').mockReturnValue(root);
      jest
        .spyOn(pathsModule, 'getWorkspacesRootDir')
        .mockReturnValue(join(root, 'workspaces'));
      jest
        .spyOn(pathsModule, 'getPreferencesFilePath')
        .mockReturnValue(join(root, 'preferences.json'));
      for (const [name, file] of [
        ['getWorkspaceConfigPath', 'workspace.json'],
        ['getWorkspaceWorktreesFilePath', 'worktrees.json'],
        ['getWorkspaceWorkEntriesFilePath', 'work-entries.json'],
        ['getSidebarItemGroupsFilePath', 'sidebar-item-groups.json'],
      ] as const)
        jest
          .spyOn(pathsModule, name)
          .mockImplementation((id) => join(root, 'workspaces', id, file));
      daemon = jest
        .spyOn(worktreeAccess, 'onDaemonShared')
        .mockResolvedValue({ groups: SERVED });
      jest
        .spyOn(bridgeWindow, 'isRemoteBridgeSender')
        .mockImplementation(({ id }) => id === PAIRED_WINDOW);
      jest
        .spyOn(bridgeWindow, 'listGoneRemoteBridgeIds')
        .mockReturnValue([CLOSED_PAIRED_WINDOW]);
      jest
        .spyOn(coworkMigrationMap, 'resolveCoworkWorkspaceId')
        .mockImplementation((id) => (id === 'old-id' ? 'current-id' : id));
      const registering = jest
        .spyOn(registerModule, 'registerIpcHandler')
        .mockImplementation((channel, handler) => {
          if (channel !== IPC_CHANNELS.sidebarItemGroupsList) return;
          list = async (scope, id = 1): Promise<SidebarItemGroup[]> => {
            const groups: unknown = await Reflect.apply(handler, undefined, [
              { sender: { id } },
              typeof scope === 'string' ? { workspaceLocalId: scope } : scope,
            ]);
            return CoreSidebarGroupListResultSchema.parse({ groups }).groups;
          };
        });
      registerSidebarItemGroupHandlers();
      registering.mockRestore();
    });
    afterEach(async () => {
      SIDEBAR_GROUP_LIST_DEADLINE.ms = DEADLINE_MS;
      __setDesktopW5FileStoreForTests(nodeW5FileStore);
      restoreStore?.();
      restoreStore = undefined;
      preferencesStore.resetPreferencesLoadErrorForTests();
      jest.restoreAllMocks();
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      await rm(root, { recursive: true, force: true });
    });

    const refusal = (
      payload: Partial<ConstructorParameters<typeof CanopyOperationError>[0]>,
    ): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'refused',
        retry: { kind: 'never' },
        ...payload,
      });
    const presented = async (read: Promise<unknown>): Promise<unknown> => {
      const channel = IPC_CHANNELS.sidebarItemGroupsList;
      const error: unknown = await read.then(
        () => null,
        (reason: unknown) => reason,
      );
      return decodeIpcAppError(
        `Error invoking remote method '${channel}': ${String(toIpcRejection(channel, error))}`,
      )?.operationFailure;
    };

    it('come from the background service, by the current id of a moved project', async () => {
      const query = jest
        .fn<
          Promise<object>,
          [
            string,
            object,
            { signal: AbortSignal; metadata: { deadlineAt: string } },
          ]
        >()
        .mockResolvedValue({ groups: SERVED });
      daemon.mockImplementation(
        (_operation: string, send: (session: object) => Promise<unknown>) =>
          send({ query }),
      );
      for (const [asked, scope] of [
        ['old-id', { workspaceId: 'current-id' }],
        [{ appAdvisor: true }, { appAdvisor: true }],
      ] as const) {
        query.mockClear();
        const started = Date.now();
        await expect(list(asked)).resolves.toEqual(SERVED);
        expect(query).toHaveBeenCalledTimes(1);
        const options = query.mock.calls[0]?.[2];
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        expect(Date.parse(options?.metadata.deadlineAt ?? '')).toBeGreaterThan(
          started,
        );
        expect(query).toHaveBeenLastCalledWith(
          'core.sidebar.group.list',
          { scope },
          expect.anything(),
        );
      }
      query.mockClear();
      await expect(list(SHARED_CONTAINER_VIEWER_PROJECT_ID)).rejects.toThrow();
      expect(query).not.toHaveBeenCalled();
    });

    it.each<[string, (id: string, member: string) => unknown, boolean?]>([
      ['cannot be reached', (): unknown => daemon.mockResolvedValue(null)],
      [
        'reports a read-only scope with the wrong refusal kind',
        (): unknown =>
          daemon.mockRejectedValue(
            refusal({ code: 'core.sidebar.readOnlyScope' }),
          ),
      ],
      [
        'does not trust this app',
        (): unknown =>
          daemon.mockRejectedValue(refusal({ kind: 'permission_denied' })),
      ],
      [
        'does not answer in time',
        (): void => {
          SIDEBAR_GROUP_LIST_DEADLINE.ms = 5;
          jest
            .spyOn(
              preferencesStore,
              'hasPendingGroupChildBranchesPreferenceOverrideReadOnly',
            )
            .mockResolvedValueOnce(false);
          daemon.mockImplementation(() => {
            SIDEBAR_GROUP_LIST_DEADLINE.ms = 60_000;
            return new Promise(() => undefined);
          });
        },
      ],
      [
        'answers nonsense',
        (): unknown => daemon.mockResolvedValue({ groups: [{ id: 'bad-id' }] }),
      ],
      [
        'cannot read its own preferences',
        (): unknown => daemon.mockRejectedValue(refusal({})),
      ],
      [
        'has not been told a changed preference',
        (): Promise<void> =>
          queue({ patch: { groupChildBranchesWithBase: false } }),
        false,
      ],
      [
        'has not been told a task was removed',
        (id, member): void =>
          workspacePersistence.markWorkspaceWorktreeRecentlyRemoved(
            id,
            member,
            NOW,
          ),
        false,
      ],
    ])(
      'come from the files here when the service %s',
      async (_case, arrange, asked = true) => {
        const member = randomUUID();
        const { id, groups } = await project('single-repo', [
          member,
          randomUUID(),
        ]);
        await expect(list(id)).resolves.toEqual(SERVED);
        daemon.mockClear();
        await arrange(id, member);
        const [read] = await list(id);
        expect(read).toMatchObject({ id: groups[0]?.id });
        expect(daemon).toHaveBeenCalledTimes(asked ? 1 : 0);
      },
    );

    it('aborts a stalled preference check before reading local groups', async (): Promise<void> => {
      const { id, groups } = await project('single-repo', [randomUUID()]);
      let observed: AbortSignal | undefined;
      SIDEBAR_GROUP_LIST_DEADLINE.ms = 5;
      jest
        .spyOn(
          preferencesStore,
          'hasPendingGroupChildBranchesPreferenceOverrideReadOnly',
        )
        .mockImplementationOnce((signal): Promise<boolean> => {
          observed = signal;
          SIDEBAR_GROUP_LIST_DEADLINE.ms = DEADLINE_MS;
          return new Promise((): void => undefined);
        });
      await expect(list(id)).resolves.toEqual(groups);
      expect(observed).toBeInstanceOf(AbortSignal);
      expect(observed?.aborted).toBe(true);
      expect(daemon).not.toHaveBeenCalled();
    });

    it('of a paired window come from the files here', async () => {
      const { id, groups } = await project('single-repo', [randomUUID()]);
      for (const sender of [PAIRED_WINDOW, CLOSED_PAIRED_WINDOW])
        await expect(list(id, sender)).resolves.toEqual(groups);
      expect(daemon).not.toHaveBeenCalled();
    });

    it.each<[string, Parameters<typeof refusal>[0], string]>([
      [
        'were saved by a newer version',
        {
          kind: 'failed_precondition',
          code: 'core.sidebar.unsupportedVersion',
          details: { version: 99 },
        },
        'SidebarItemGroupsVersionError',
      ],
      [
        'have a supported version reported as unsupported',
        {
          kind: 'failed_precondition',
          code: 'core.sidebar.unsupportedVersion',
          details: { version: 1 },
        },
        'CanopyOperationError',
      ],
      [
        'have an unknown version',
        {
          kind: 'failed_precondition',
          code: 'core.sidebar.unsupportedVersion',
        },
        'CanopyOperationError',
      ],
      [
        'belong to a project that cannot be read',
        {
          code: 'core.sidebar.workspaceUnavailable',
          retry: { kind: 'same_request' },
        },
        'Error',
      ],
      [
        'belong to a project whose tasks cannot be read',
        {
          code: 'core.sidebar.workspaceUnavailable',
          details: { reason: 'worktreesUnavailable' },
          retry: { kind: 'same_request' },
        },
        'WorktreeUpdateRefusedError',
      ],
      [
        'are too large',
        {
          kind: 'resource_exhausted',
          code: 'core.sidebar.workspaceUnavailable',
          details: { reason: 'fileTooLarge', maxBytes: 16 },
        },
        'SidebarItemGroupsFileTooLargeError',
      ],
      [
        'are read-only',
        { kind: 'failed_precondition', code: 'core.sidebar.readOnlyScope' },
        'CanopyOperationError',
      ],
    ])(
      'are refused, not read here, when they %s',
      async (_case, payload, name) => {
        const { id } = await project('single-repo', [randomUUID()]);
        const error = refusal(payload);
        daemon.mockRejectedValue(error);
        await expect(list(id)).rejects.toHaveProperty('constructor.name', name);
        expect(await presented(list(id))).toEqual({
          status: error.payload.kind,
          code: error.payload.code,
          retry: error.payload.retry,
        });
      },
    );

    it('follow saved and still unsaved preferences without changing any file', async () => {
      const [base = '', child = ''] = [randomUUID(), randomUUID()];
      const { id } = await project(
        'single-repo',
        [base, child],
        [
          { uuid: base, displayName: 'base', branchName: 'base' },
          {
            uuid: child,
            displayName: 'child',
            branchName: 'child',
            trackedBaseBranch: 'base',
          },
        ].map((row) => ({ ...row, createdAt: NOW })),
      );
      daemon.mockResolvedValue(null);
      const members = async (): Promise<string[] | undefined> =>
        (await list(id))[0]?.memberIds;
      await write('preferences.json', '{damaged');
      await write('preferences.last-good.json', {
        version: 1,
        preferences: { groupChildBranchesWithBase: true },
      });
      const files = await readdir(root);
      expect(await members()).toEqual([base]);
      expect(await readdir(root)).toEqual(files);
      expect(await readFile(join(root, 'preferences.json'), 'utf8')).toBe(
        '{damaged',
      );
      await queue({ patch: { groupChildBranchesWithBase: false } });
      expect(await members()).toEqual([base, child]);
      await queue({
        base: { groupChildBranchesWithBase: false },
        patch: { groupChildBranchesWithBase: false },
      });
      expect(await members()).toEqual([base]);
      daemon.mockResolvedValue({ groups: SERVED });
      await expect(list(id)).resolves.toEqual(SERVED);
    });

    it('do not go back to a preference that was already sent, though its note stays on disk', async () => {
      await write('preferences.json', {
        version: 2,
        preferences: { groupChildBranchesWithBase: true },
      });
      await queue({ patch: { groupChildBranchesWithBase: false } });
      const store = new PreferenceOutboxStore(() => root);
      jest.spyOn(store, 'write').mockRejectedValue(new Error('Disk full.'));
      let saved = DESKTOP_PREFERENCES_CODEC.normalize(
        { groupChildBranchesWithBase: true },
        'persisted',
      );
      const client: DaemonPreferencesClient<DomainPreferencesData> = {
        read: () => Promise.resolve(saved),
        readAuthority: () =>
          Promise.resolve({ authority: 'ok', preferences: saved }),
        readStoredPayload: () => Promise.resolve({ kind: 'missing' }),
        hasPersistedState: () => Promise.resolve(true),
        update: async (updater) => {
          const previous = saved;
          const patch = await updater(previous, {
            persisted: true,
            generation: 1,
            lastEnablementAwareGeneration: null,
            enablementChainSinceGeneration: null,
          });
          saved = DESKTOP_PREFERENCES_CODEC.normalize(
            { ...previous, ...patch },
            'persisted',
          );
          return { previous, next: saved };
        },
        stampGeneration: () => Promise.resolve('present'),
        runSerialized: (operation) =>
          operation(
            () => Promise.resolve({ authority: 'ok', preferences: saved }),
            () => Promise.resolve(saved),
            () => Promise.resolve(true),
          ),
        flush: () => Promise.resolve(),
        idle: () => Promise.resolve(),
        refresh: () => Promise.resolve(),
        isRecoveryLatched: () => false,
        holdsSaves: () => false,
        isLive: () => true,
        acknowledged: () => saved,
        peekLoadError: () => null,
        acknowledgeLoadError: () => undefined,
        migrationTimestamp: () => NOW,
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
              document: join(root, 'preferences.json'),
              lastGood: join(root, 'preferences.last-good.json'),
              usageDataDenials: join(root, 'usage-data-denied.json'),
            },
            USAGE_DATA_KEYS,
            signal,
          ),
        warn: () => undefined,
        log: { error: () => undefined },
        createClient: () => client,
      });
      const grouping = async (): Promise<unknown> =>
        (await port.projectReadOnly()).projected.groupChildBranchesWithBase;
      try {
        expect(await grouping()).toBe(false);
        await port.drain();
        expect(port.pending()).toBe(0);
        expect(await grouping()).toBe(true);
      } finally {
        port.dispose();
      }
    });

    type Authority = 'live' | 'unreachable' | 'stalled' | 'refused';
    function useAuthority(state: { capture: Authority }): void {
      const unreachable = (): Promise<never> =>
        Promise.reject(new W5AuthorityUnreachableError('refused', 'connect'));
      const whenReached = <T>(answer: T): Promise<T> =>
        state.capture === 'unreachable'
          ? unreachable()
          : Promise.resolve(answer);
      const capture: W5RecordPortTransport['capture'] = async (
        request,
        signal,
      ) => {
        if (state.capture === 'unreachable') return unreachable();
        if (state.capture === 'refused')
          throw new W5CommitRefusedError('invalid-state', 'Root changed', {
            capture: 'root-changed',
          });
        if (state.capture === 'stalled')
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        return {
          files: await Promise.all(
            request.files.map(async (file) => {
              if (file.kind !== 'manifest' && file.kind !== 'worktrees')
                return { kind: file.kind, state: 'absent' as const };
              const { kind, workspaceId } = file;
              const name = kind === 'manifest' ? 'workspace' : 'worktrees';
              const raw = await readFile(
                join(root, 'workspaces', workspaceId, `${name}.json`),
              ).catch((error: unknown): null => {
                if (Reflect.get(Object(error), 'code') === 'ENOENT')
                  return null;
                throw error;
              });
              return raw === null
                ? { kind, workspaceId, state: 'absent' as const }
                : {
                    kind,
                    workspaceId,
                    state: 'present' as const,
                    base64: raw.toString('base64'),
                  };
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
        };
      };
      restoreStore = installW5DaemonRecordStoreForTests(
        createW5DaemonRecordStore({
          root: join(root, 'workspaces'),
          transport: {
            capture,
            recovery: () =>
              whenReached({
                applied: [],
                recoveryRequired: [],
                recoveryRequiredDetails: [],
                interruptedReservations: 0,
                recoveryRequiredReservations: [],
              }),
            commit: () =>
              Promise.reject(
                new W5CommitRefusedError('invalid-state', 'Not saved', {
                  reason: 'outer-refused',
                }),
              ),
            lookupReceipt: () => whenReached({ status: 'none' }),
            listReservations: () => whenReached({ reservations: [] }),
            reserve: () => Promise.resolve(),
            updateReservationDiagnostics: () => Promise.resolve(),
            releaseReservation: () => Promise.resolve(),
            markReservationRecoveryRequired: () => Promise.resolve(),
          },
        }),
      );
    }

    it('and a removed task stay removed when putting it back could not be saved', async () => {
      const [kept = '', removed = ''] = [randomUUID(), randomUUID()];
      const { id } = await project('single-repo', [kept, removed]);
      const {
        hasRecentlyRemovedWorktrees: unsaved,
        isWorkspaceWorktreeRecentlyRemoved,
        removeWorkspaceWorktrees: remove,
        restoreWorkspaceWorktrees: restore,
        updateWorkspaceWorktrees: update,
      } = workspacePersistence;
      const isRemoved = (): boolean =>
        isWorkspaceWorktreeRecentlyRemoved(id, removed, NOW);
      expect(await remove(id, ({ uuid }) => uuid === removed)).toHaveLength(1);
      expect([isRemoved(), unsaved(id)]).toEqual([true, false]);
      await expect(list(id)).resolves.toEqual(SERVED);

      const row = {
        uuid: removed,
        displayName: 'removed',
        branchName: 'restored',
        createdAt: NOW,
      };
      await restore(id, [{ ...row, branchName: 'removed' }]);
      expect(isRemoved()).toBe(false);
      workspacePersistence.markWorkspaceWorktreeRecentlyRemoved(
        id,
        removed,
        NOW,
      );
      useAuthority({ capture: 'live' });
      let seen: string[] = [];
      const changes: (() => Promise<unknown>)[] = [
        () => remove(id, () => false),
        () => restore(id, [row]),
        () =>
          update(
            id,
            (rows) => [...rows.filter(({ uuid }) => uuid !== removed), row],
            { restoreWorktrees: [{ uuid: removed, createdAt: NOW }] },
          ),
        async () => {
          await restore(id, [row]);
          expect(isRemoved()).toBe(false);
          await update(id, (rows) => {
            seen = rows.map(({ uuid }) => uuid);
            return rows.map((each) => ({ ...each, branchName: 'renamed' }));
          });
        },
      ];
      for (const change of changes) {
        await expect(
          withW5Commit({ operation: 'test.refused' }, change),
        ).rejects.toThrow(W5CommitRefusedError);
        expect([isRemoved(), unsaved(id)]).toEqual([true, true]);
      }
      expect(seen).toContain(removed);
      __setDesktopW5FileStoreForTests(nodeW5FileStore);
      restoreStore?.();
      restoreStore = undefined;
      await update(id, (rows) => rows.filter(({ uuid }) => uuid !== removed));
      expect(unsaved(id)).toBe(false);
    });

    it('are read here while project records cannot be, but never for a paired window', async () => {
      const code = await project('single-repo', [randomUUID()]);
      const cowork = await project(
        'cowork',
        ['entry-1'],
        [
          {
            id: 'entry-1',
            createdAt: NOW,
            title: 'Large',
            summary: { text: 'x'.repeat(2 * 1024 * 1024) },
          },
        ],
      );
      const unavailable = 'Sidebar group project is unavailable';
      daemon.mockResolvedValue(null);
      const authority: { capture: Authority } = { capture: 'unreachable' };
      useAuthority(authority);
      for (const { id, groups } of [code, cowork])
        await expect(list(id)).resolves.toEqual(groups);
      await expect(list(cowork.id, PAIRED_WINDOW)).rejects.toThrow(unavailable);

      authority.capture = 'stalled';
      await expect(list(code.id)).resolves.toEqual(code.groups);

      authority.capture = 'live';
      const release = Promise.withResolvers<void>();
      const locked = Promise.withResolvers<void>();
      const writing = withW5RepositoryLock(
        {
          kind: 'list',
          path: pathsModule.getWorkspaceWorktreesFilePath(cowork.id),
        },
        () => {
          locked.resolve();
          return release.promise;
        },
      );
      try {
        await locked.promise;
        await expect(list(cowork.id, PAIRED_WINDOW)).resolves.toEqual(
          cowork.groups,
        );
      } finally {
        release.resolve();
        await writing;
      }

      authority.capture = 'refused';
      for (const { id } of [code, cowork])
        await expect(list(id)).rejects.toThrow(unavailable);
    });

    it('forwards a live capture signal and skips captures aborted during handoff', async (): Promise<void> => {
      const outcome = Promise.withResolvers<W5CommitLogFileStore>();
      const captured: W5CaptureRequest[] = [];
      const signals: (AbortSignal | undefined)[] = [];
      const innerCapture = (
        asked: W5CaptureRequest,
        signal?: AbortSignal,
      ): Promise<never> => {
        captured.push(asked);
        signals.push(signal);
        return Promise.reject(new Error('inner capture'));
      };
      const store = createW5HandoffStore(outcome.promise);
      const request: W5CaptureRequest = {
        files: [{ kind: 'worktrees', workspaceId: 'ws-handoff' }],
        discoverWorkspaces: false,
      };
      const capture = (signal: AbortSignal): Promise<unknown> => {
        if (!store.capture) throw new Error('The handoff store has no capture');
        return store.capture(request, signal);
      };
      const aborted = new AbortController();
      const pending = capture(aborted.signal);
      aborted.abort();
      outcome.resolve({
        ...createW5DegradedStore(new W5DaemonHandoffError('cancelled')),
        capture: innerCapture,
      });
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(captured).toEqual([]);

      const live = new AbortController();
      await expect(capture(live.signal)).rejects.toThrow('inner capture');
      expect(captured).toEqual([request]);
      expect(signals[0]).toBe(live.signal);
      expect(signals).toHaveLength(1);
    });

    it('are read here after the service failed to take over, unless they are too large', async () => {
      const { id, groups } = await project('single-repo', [randomUUID()]);
      const error = new W5DaemonHandoffError('daemon_unavailable');
      const failed = Promise.reject(error);
      const handoff = createW5HandoffStore(failed);
      __setDesktopW5FileStoreForTests(handoff);
      await expect(failed).rejects.toBe(error);
      expect(w5HandoffStoreFailure(handoff)).toBe(error);
      daemon.mockResolvedValue(null);
      await expect(list(id, PAIRED_WINDOW)).rejects.toHaveProperty(
        'constructor.name',
        'WorktreeUpdateRefusedError',
      );
      await expect(list(id)).resolves.toEqual(groups);
      await write(
        `workspaces/${id}/sidebar-item-groups.json`,
        ' '.repeat(16 * 1024 * 1024 + 1),
      );
      expect(await presented(list(id))).toEqual({
        status: 'resource_exhausted',
        code: 'core.sidebar.workspaceUnavailable',
        retry: { kind: 'never' },
      });
    });

    it('stop loading when the files here do not answer either', async () => {
      SIDEBAR_GROUP_LIST_DEADLINE.ms = 10;
      let reading: AbortSignal | undefined;
      await expect(
        withSidebarGroupListFallbackDeadline((signal) => {
          reading = signal;
          return new Promise(() => undefined);
        }),
      ).rejects.toThrow('Sidebar item group list timed out.');
      expect(reading?.aborted).toBe(true);
    });
  });
}
