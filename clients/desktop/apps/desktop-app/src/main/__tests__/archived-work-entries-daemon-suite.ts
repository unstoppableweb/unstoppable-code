// CAN-9912 (work-entries:list-archived): the Remote Control archive overview
// is answered by core-daemon's core.archive.workEntry.list on the archive
// list's gate and session, on macOS, Linux and Windows. The registered IPC
// handler runs against the real daemon module over the same data root as
// Electron main's retained in-process read, and both answer alike. Main reads
// in process only for a daemon that does not advertise the read, or for a
// cowork home whose archived chats are still legacy files (main alone reads
// and migrates those). An outage is execution_failed with nothing read in
// process, and a project the daemon does not list is not_found.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as CoreClient from '@canopy/core-client';
import type * as CoreRuntime from '@canopy/core-runtime';
import type * as CoreRuntimeStorage from '@canopy/core-runtime/storage';
import type * as DaemonArchiveReads from '../../../../core-daemon/src/archive-reads-source';
import type * as ElectronDaemonConnection from '../canopy-runtime/electron-daemon-connection';
import type { RemoteControlArchivedWorkEntriesListResult } from '@canopy/protocol/remote-control/shell';

const COWORK = 'ws-golden-cowork';
const CODE_PROJECT = 'ws-golden-code';
const LIST = 'core.archive.workEntry.list';

type Handler = (event: unknown, request: unknown) => Promise<unknown>;

const mockHandlers = new Map<string, Handler>();
const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
const mockNoteFallback = jest.fn();
const mockListCowork = jest.fn<Promise<{ id: string }[]>, []>();
let mockLatched = false;
let mockPlatform = 'darwin';

function emptyModule(): Record<string, never> {
  return {};
}

function forgetDoMock(modulePath: string): void {
  jest.doMock(modulePath, emptyModule);
  jest.dontMock(modulePath);
}

const MOCKED = [
  '../ipc/register',
  '../canopy-runtime/electron-daemon-access',
  '../canopy-runtime/electron-daemon-health',
  '@canopy/core-platform',
  '../lib/cowork-workspace-crud',
  '../lib/sidebar-items',
] as const;

/**
 * Registered by workspace-type-convert-equivalence-golden.test.ts, the L6
 * main and daemon equivalence golden (CAN-9912).
 */
export function registerArchivedWorkEntriesDaemonSuite(): void {
  describe('work-entries:list-archived on core-daemon (CAN-9912)', () => {
    let root: string;
    let originalDataDir: string | undefined;
    let CanopyClientError: typeof CoreClient.CanopyClientError;
    let CanopyOperationError: typeof CoreRuntime.CanopyOperationError;
    let STORAGE_OWNERSHIP: typeof CoreRuntimeStorage.STORAGE_OWNERSHIP;
    let daemonReads: typeof DaemonArchiveReads;
    let markUnreachable: typeof ElectronDaemonConnection.markUnreachable;

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'can9912-we-list-')));
      originalDataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = root;
      mockHandlers.clear();
      mockGet.mockReset();
      mockNoteFallback.mockReset();
      mockListCowork.mockReset().mockResolvedValue([{ id: COWORK }]);
      mockLatched = false;
      mockPlatform = 'darwin';
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../ipc/register', () => ({
          registerIpcHandler: (channel: string, handler: Handler): void => {
            mockHandlers.set(channel, handler);
          },
        }));
        jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
          getElectronDaemonConnections: (): unknown => ({
            get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
          }),
          getElectronDaemonFilesContext: (): Promise<unknown> =>
            Promise.resolve({ authorityId: 'local', canonicalDataRoot: root }),
        }));
        jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: (): unknown => ({
            setConsumerEnabled: (): void => undefined,
            isLatched: (): boolean => mockLatched,
            noteFallback: (...args: unknown[]): void => {
              mockNoteFallback(...args);
            },
          }),
        }));
        jest.doMock('@canopy/core-platform', () => ({
          ...jest.requireActual<Record<string, unknown>>(
            '@canopy/core-platform',
          ),
          hostPlatformOperatingSystem: (): string => mockPlatform,
        }));
        // Main's in-process membership read (sidebar + cowork list) is pinned
        // by its own goldens; here it names the fixture's cowork project.
        jest.doMock('../lib/cowork-workspace-crud', () => ({
          listCoworkWorkspacesAsChatProjects: (): Promise<{ id: string }[]> =>
            mockListCowork(),
        }));
        jest.doMock('../lib/sidebar-items', () => ({
          readAllSidebarItemsSnapshot: (): Promise<unknown> =>
            Promise.resolve({}),
        }));
        ({ CanopyClientError } = await import('@canopy/core-client'));
        ({ CanopyOperationError } = await import('@canopy/core-runtime'));
        ({ STORAGE_OWNERSHIP } = await import('@canopy/core-runtime/storage'));
        ({ markUnreachable } =
          await import('../canopy-runtime/electron-daemon-connection'));
        daemonReads =
          await import('../../../../core-daemon/src/archive-reads-source');
        const { registerArchivedWorkEntryHandlers } =
          await import('../ipc/work-entries-archived');
        registerArchivedWorkEntryHandlers();
      });
    });

    afterEach(async () => {
      for (const name of MOCKED) forgetDoMock(name);
      if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = originalDataDir;
      await rm(root, { recursive: true, force: true });
    });

    async function writeJson(path: string, value: unknown): Promise<void> {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(value), 'utf8');
    }

    async function container(
      id: string,
      fields: Record<string, unknown>,
    ): Promise<void> {
      await writeJson(
        join(
          root,
          'workspaces',
          COWORK,
          'archived-containers',
          id,
          'container.json',
        ),
        {
          version: 1,
          kind: 'work-entry',
          id,
          projectId: COWORK,
          name: id,
          createdAt: '2026-12-01T00:00:00.000Z',
          archivedAt: '2026-12-02T00:00:00.000Z',
          retentionDays: 30,
          expiresAt: '2099-01-01T00:00:00.000Z',
          chatCount: 0,
          archivedChatCount: 0,
          executionCount: 0,
          ...fields,
        },
      );
    }

    async function historyMeta(chatId: string, meta: unknown): Promise<void> {
      await writeJson(
        join(root, 'workspaces', COWORK, 'chat-history', chatId, 'meta.json'),
        meta,
      );
    }

    /** One cowork project with Work Entry containers and legacy chat history. */
    async function seed(): Promise<void> {
      await writeJson(join(root, 'workspaces', 'index.json'), {
        version: 1,
        workspaces: [
          { id: COWORK, name: 'Cowork', type: 'cowork', color: '#000000' },
          {
            id: CODE_PROJECT,
            name: 'Code',
            type: 'single-repo',
            color: '#000000',
          },
        ],
      });
      await container('we-deleted', { name: 'Deleted entry' });
      await container('we-locked', {
        name: 'Locked entry',
        lockedAt: '2026-12-04T00:00:00.000Z',
      });
      await container('we-expired', {
        name: 'Expired entry',
        expiresAt: '2020-01-01T00:00:00.000Z',
      });
      await container('wt-container', { kind: 'worktree', name: 'Worktree' });
      await historyMeta('chat-custom', {
        id: 'chat-custom',
        title: 'Generated',
        customTitle: 'Named by me',
        description: 'desc',
        createdAt: '2026-12-01T00:00:00.000Z',
        archived: true,
        archivedAt: '2026-12-06T00:00:00.000Z',
      });
      await historyMeta('chat-plain', {
        id: 'chat-plain',
        description: 'Only a description',
        createdAt: '2026-12-01T00:00:00.000Z',
        lastMessageAt: '2026-12-07T00:00:00.000Z',
        archived: true,
      });
      await historyMeta('chat-open', {
        id: 'chat-open',
        title: 'Still open',
        description: '',
        createdAt: '2026-12-08T00:00:00.000Z',
      });
    }

    /** The cowork home's archived chats as legacy (v1) files. */
    async function legacyHomeArchives(): Promise<void> {
      const ws = join(root, 'workspaces', COWORK);
      await writeJson(join(ws, 'chats', 'home.json'), { version: 1, tabs: [] });
      await writeJson(join(ws, 'chat-archives', 'home.json'), {
        version: 1,
        archived: [
          {
            tab: {
              id: 'home-archived',
              title: 'Home chat',
              createdAt: '2026-12-03T00:00:00.000Z',
              messages: [],
            },
            archivedAt: '2026-12-05T00:00:00.000Z',
            turnCount: 0,
          },
        ],
      });
    }

    /**
     * A daemon session double that answers with the real daemon module over
     * the same data root, refusals as the client surfaces them.
     */
    function daemonSession(advertised = true): {
      client: unknown;
      query: jest.Mock;
    } {
      const reads = daemonReads.createDaemonArchiveChatReads({
        dataRoot: root,
        host: daemonReads.createDaemonArchiveListHost({ dataRoot: root }),
        ownership: STORAGE_OWNERSHIP,
      });
      const query = jest.fn(async (operation: string, params: unknown) => {
        expect(operation).toBe(LIST);
        try {
          return await reads[LIST](params as never, {} as never);
        } catch (error) {
          if (error instanceof CanopyOperationError)
            throw new CanopyClientError(error.payload);
          throw error;
        }
      });
      const manifest = {
        has: (kind: string, name: string): boolean =>
          advertised && kind === 'operations' && name === LIST,
      };
      return {
        client: { query, signal: new AbortController().signal, manifest },
        query,
      };
    }

    function invoke(request: unknown): Promise<unknown> {
      const handler = mockHandlers.get('work-entries:list-archived');
      if (!handler)
        throw new Error('work-entries:list-archived not registered');
      return handler({}, request);
    }

    async function refusal(
      promise: Promise<unknown>,
    ): Promise<{ name: string; code: unknown }> {
      const error: unknown = await promise.then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      return {
        name: (error as Error).name,
        code: (error as { code?: unknown }).code,
      };
    }

    const CONTAINERS = [
      {
        id: 'we-deleted',
        title: 'Deleted entry',
        state: 'deleted',
        archivedAt: '2026-12-02T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
      {
        id: 'we-locked',
        title: 'Locked entry',
        state: 'archived',
        archivedAt: '2026-12-04T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    ];
    const HISTORY_CHATS = [
      {
        id: 'chat-plain',
        title: 'Only a description',
        state: 'archived',
        archivedAt: '2026-12-07T00:00:00.000Z',
        legacyChat: true,
      },
      {
        id: 'chat-custom',
        title: 'Named by me',
        state: 'archived',
        archivedAt: '2026-12-06T00:00:00.000Z',
        legacyChat: true,
      },
    ];

    function expectOverview(
      result: unknown,
      chats: readonly Record<string, unknown>[],
    ): void {
      const { items, nextOffset } =
        result as RemoteControlArchivedWorkEntriesListResult;
      expect(nextOffset).toBeNull();
      expect(items.slice(0, 2)).toEqual(expect.arrayContaining(CONTAINERS));
      expect(items.slice(2)).toEqual(chats);
    }

    it.each(['darwin', 'linux', 'win32'])(
      'answers from the daemon on %s with only the archive read grant, as main reads the same files',
      async (platform) => {
        mockPlatform = platform;
        await seed();
        const session = daemonSession();
        mockGet.mockResolvedValue({ client: session.client });

        const onDaemon = await invoke({ projectLocalId: COWORK });

        expect(session.query).toHaveBeenCalledTimes(1);
        expect(session.query).toHaveBeenCalledWith(LIST, {
          workspaceId: COWORK,
        });
        const [caller] = mockGet.mock.calls[0] ?? [];
        expect(caller).toMatchObject({
          clientInstanceId: 'electron-main:archive-list-reads',
          grants: ['core.archive.read'],
        });
        expect(mockListCowork).not.toHaveBeenCalled();
        expectOverview(onDaemon, HISTORY_CHATS);

        // Main's retained read over the same files gives the same overview.
        mockGet.mockResolvedValue({ client: daemonSession(false).client });
        const inProcess = await invoke({ projectLocalId: COWORK });
        expect(mockListCowork).toHaveBeenCalledTimes(1);
        expect(inProcess).toEqual(onDaemon);
      },
    );

    it('reads a cowork home whose archived chats are legacy files in process, after the daemon refuses it', async () => {
      await seed();
      await legacyHomeArchives();
      const session = daemonSession();
      mockGet.mockResolvedValue({ client: session.client });

      const result = await invoke({ projectLocalId: COWORK });

      expect(session.query).toHaveBeenCalledTimes(1);
      expect(mockListCowork).toHaveBeenCalledTimes(1);
      expectOverview(result, [
        ...HISTORY_CHATS,
        {
          id: 'home-archived',
          title: 'Home chat',
          state: 'archived',
          archivedAt: '2026-12-05T00:00:00.000Z',
          legacyChat: true,
        },
      ]);
    });

    it('answers not_found for a project the daemon does not list as cowork', async () => {
      await seed();
      mockGet.mockResolvedValue({ client: daemonSession().client });
      for (const projectLocalId of [CODE_PROJECT, 'ws-unknown'])
        expect(await refusal(invoke({ projectLocalId }))).toEqual({
          name: 'RemoteControlServiceError',
          code: 'not_found',
        });
      expect(mockListCowork).not.toHaveBeenCalled();
    });

    it('refuses execution_failed during an outage, with nothing read in process', async () => {
      await seed();
      mockLatched = true;
      expect(await refusal(invoke({ projectLocalId: COWORK }))).toEqual({
        name: 'RemoteControlServiceError',
        code: 'execution_failed',
      });
      expect(mockGet).not.toHaveBeenCalled();

      mockLatched = false;
      mockGet.mockRejectedValue(
        markUnreachable(new Error('down'), 'connection_lost'),
      );
      expect(await refusal(invoke({ projectLocalId: COWORK }))).toEqual({
        name: 'RemoteControlServiceError',
        code: 'execution_failed',
      });
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'archive_list_reads',
        'connection_lost',
      );
      expect(mockListCowork).not.toHaveBeenCalled();
    });

    it('refuses an invalid request before any read', async () => {
      for (const request of [
        undefined,
        { projectLocalId: '../escape' },
        { projectLocalId: COWORK, offset: 1 },
      ])
        expect(await refusal(invoke(request))).toEqual({
          name: 'RemoteControlServiceError',
          code: 'invalid_payload',
        });
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockListCowork).not.toHaveBeenCalled();
    });
  });
}
