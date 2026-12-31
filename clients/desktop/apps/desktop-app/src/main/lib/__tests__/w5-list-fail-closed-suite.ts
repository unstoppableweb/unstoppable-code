import { CanopyClientError } from '@canopy/core-client';
import * as platform from '@canopy/core-platform';
import { createCoreWorkspaceInstructionsHandlers } from '@canopy/core-runtime/node/workspace/workspace-instructions';
import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import * as access from '../../canopy-runtime/electron-daemon-access';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import * as health from '../../canopy-runtime/electron-daemon-health';
import * as worktreeRoute from '../../canopy-runtime/daemon-worktree-read-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as archives from '../archived-containers';
import * as archiveRoute from '../daemon-archive-list-route';
import { withDaemonWorkspaceInstructions } from '../daemon-workspace-instructions-route';
import * as workspaceRoute from '../daemon-workspace-read-route';
import * as w5Gate from '../w5-flip-gate';
import { registerWorktreeWriteRefusalSuite } from './worktree-write-refusal-suite';

type Platform = 'darwin' | 'linux' | 'win32';
type Read = (
  caller: CanopyCallerDescriptor,
  options?: { readonly legacy?: boolean; readonly cursor?: string },
) => Promise<unknown>;

const OPERATIONS = [
  'core.worktree.list',
  'core.worktree.get',
  'core.workspace.list',
  'core.workspace.get',
] as const;
type Operation = (typeof OPERATIONS)[number];

const unavailable = {
  payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
};
const unserved = {
  payload: {
    kind: 'capability_unavailable',
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  },
};

export function registerW5ListFailClosedSuite(): void {
  registerWorktreeWriteRefusalSuite();

  describe('W5 list and get reads fail closed with no in-process fallback (CAN-9912 D3-1)', () => {
    const inProcess = jest.fn(() => Promise.resolve({ inProcess: true }));
    const get = jest.fn<Promise<unknown>, [unknown, unknown]>();
    const noteFallback = jest.fn();
    let latched = false;
    let host: Platform = 'linux';
    let w5Compiled = true;
    const spies: jest.SpyInstance[] = [];

    const windowCaller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:931',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.worktree.read', 'core.workspace.read'],
    };
    const relayCaller: CanopyCallerDescriptor = {
      ...windowCaller,
      principalId: 'local-desktop-renderer:main',
      clientInstanceId: 'renderer-relay:931',
    };
    const bridgeCaller: CanopyCallerDescriptor = {
      ...windowCaller,
      principalId: 'remote-device:controller-931',
      clientInstanceId: 'remote-bridge:931',
    };
    const agentCaller: CanopyCallerDescriptor = {
      ...windowCaller,
      principalId: 'local-desktop-agent',
      clientInstanceId: 'agent-action:931',
    };

    const scope = {
      workspaceId: 'ws-d3-1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    };
    const reads: Record<Operation, Read> = {
      'core.worktree.list': (caller, options) =>
        worktreeRoute.readWorktreeListInDaemon(
          {
            scope,
            ...(options?.cursor !== undefined
              ? { cursor: options.cursor }
              : {}),
          },
          caller,
          options?.legacy === true,
          inProcess as never,
        ),
      'core.worktree.get': (caller, options) =>
        worktreeRoute.readWorktreeGetInDaemon(
          { worktreeId: 'wt-d3-1', scope },
          caller,
          options?.legacy === true,
          inProcess as never,
        ),
      'core.workspace.list': (caller, options) =>
        workspaceRoute.readWorkspaceListInDaemon(
          options?.cursor !== undefined ? { cursor: options.cursor } : {},
          caller,
          options?.legacy === true,
          inProcess as never,
        ),
      'core.workspace.get': (caller, options) =>
        workspaceRoute.readWorkspaceGetInDaemon(
          { workspaceId: 'ws-d3-1' },
          caller,
          options?.legacy === true,
          inProcess as never,
        ),
    };

    function serve(
      query: jest.Mock,
      advertised: readonly string[] = OPERATIONS,
    ): void {
      get.mockImplementation(() =>
        Promise.resolve({
          client: {
            query,
            signal: new AbortController().signal,
            manifest: {
              has: (_section: string, operation: string) =>
                advertised.includes(operation),
            },
          },
        }),
      );
    }

    beforeEach(() => {
      inProcess.mockClear();
      get.mockReset();
      noteFallback.mockReset();
      latched = false;
      host = 'linux';
      w5Compiled = true;
      worktreeRoute.resetDaemonWorktreeReadsForTests();
      workspaceRoute.resetDaemonWorkspaceCursorsForTests();
      spies.push(
        jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
          get: (caller: unknown, signal: unknown) => get(caller, signal),
        } as unknown as ReturnType<typeof access.getElectronDaemonConnections>),
        jest
          .spyOn(access, 'getElectronDaemonFilesContext')
          .mockResolvedValue({ authorityId: 'daemon-authority' } as never),
        jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => latched,
          setConsumerEnabled: (): void => undefined,
          noteFallback,
        } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
        jest
          .spyOn(platform, 'hostPlatformOperatingSystem')
          .mockImplementation(() => host),
        jest
          .spyOn(w5Gate, 'isW5DaemonFlipCompiled')
          .mockImplementation(() => w5Compiled),
      );
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
      worktreeRoute.resetDaemonWorktreeReadsForTests();
      workspaceRoute.resetDaemonWorkspaceCursorsForTests();
    });

    it('keeps win32 selected on both route tables', () => {
      expect(worktreeRoute.DAEMON_WORKTREE_READ_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(workspaceRoute.DAEMON_WORKSPACE_READ_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'answers all four reads from the daemon for a window and a main relay caller on %s',
      async (os) => {
        host = os;
        const query = jest.fn((operation: string) =>
          Promise.resolve({ daemon: operation }),
        );
        serve(query);
        for (const caller of [windowCaller, relayCaller]) {
          for (const operation of OPERATIONS) {
            await expect(reads[operation](caller)).resolves.toEqual({
              daemon: operation,
            });
          }
        }
        expect(query).toHaveBeenCalledTimes(OPERATIONS.length * 2);
        expect(inProcess).not.toHaveBeenCalled();
      },
    );

    it.each(['darwin', 'linux', 'win32'] as const)(
      'refuses all four reads as unavailable on a latched or unreachable daemon on %s, with nothing read in process',
      async (os) => {
        host = os;
        latched = true;
        for (const operation of OPERATIONS) {
          await expect(reads[operation](windowCaller)).rejects.toMatchObject(
            unavailable,
          );
        }
        expect(get).not.toHaveBeenCalled();
        latched = false;
        get.mockImplementation(() =>
          Promise.reject(
            markUnreachable(new Error('dial failed'), 'connect_timeout'),
          ),
        );
        for (const operation of OPERATIONS) {
          await expect(reads[operation](windowCaller)).rejects.toMatchObject(
            unavailable,
          );
        }
        expect(noteFallback).toHaveBeenCalledWith(
          'worktree_reads',
          'connect_timeout',
        );
        expect(noteFallback).toHaveBeenCalledWith(
          'workspace_reads',
          'connect_timeout',
        );
        expect(inProcess).not.toHaveBeenCalled();
      },
    );

    it.each(['darwin', 'linux', 'win32'] as const)(
      'refuses a worktree list and get the daemon does not advertise as typed capability_unavailable on %s, sending nothing and reading nothing in process',
      async (os) => {
        host = os;
        const query = jest.fn();
        serve(query, ['core.workspace.list', 'core.workspace.get']);
        for (const operation of [
          'core.worktree.list',
          'core.worktree.get',
        ] as const) {
          const refusal: unknown = await reads[operation](windowCaller).then(
            () => null,
            (error: unknown) => error,
          );
          expect(refusal).toMatchObject(unserved);
          expect(
            (refusal as { payload: { message: string } }).payload.message,
          ).toContain(operation);
        }
        expect(query).not.toHaveBeenCalled();
        expect(inProcess).not.toHaveBeenCalled();
      },
    );

    it('refuses a daemon capability_unavailable answer typed for all four reads, never reading in process', async () => {
      const query = jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'capability_unavailable',
            message: 'Not served to this peer.',
            retry: { kind: 'never' },
          }),
        ),
      );
      serve(query);
      for (const operation of [
        'core.worktree.list',
        'core.worktree.get',
      ] as const) {
        await expect(reads[operation](windowCaller)).rejects.toMatchObject(
          unserved,
        );
      }
      for (const operation of [
        'core.workspace.list',
        'core.workspace.get',
      ] as const) {
        await expect(reads[operation](windowCaller)).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
      }
      expect(query).toHaveBeenCalledTimes(OPERATIONS.length);
      expect(inProcess).not.toHaveBeenCalled();
    });

    it('refuses a worktree list cursor the daemon did not mint as expired on a selected host, sending nothing and reading nothing in process', async () => {
      const query = jest.fn();
      serve(query);
      await expect(
        reads['core.worktree.list'](windowCaller, { cursor: 'not-minted' }),
      ).rejects.toMatchObject({
        payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
      });
      expect(get).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
    });

    it('resumes a daemon-minted worktree list cursor on the daemon', async () => {
      const query = jest
        .fn()
        .mockResolvedValueOnce({ items: [], nextCursor: 'minted-1' })
        .mockResolvedValueOnce({ items: [], nextCursor: null });
      serve(query);
      await expect(reads['core.worktree.list'](windowCaller)).resolves.toEqual({
        items: [],
        nextCursor: 'minted-1',
      });
      await expect(
        reads['core.worktree.list'](windowCaller, { cursor: 'minted-1' }),
      ).resolves.toEqual({ items: [], nextCursor: null });
      expect(query).toHaveBeenLastCalledWith(
        'core.worktree.list',
        expect.objectContaining({ cursor: 'minted-1' }),
      );
      expect(inProcess).not.toHaveBeenCalled();
    });

    it("keeps a legacy capture projection, a Remote Control bridge and an agent action on main's sole path, never reaching the daemon, even when it is latched", async () => {
      latched = true;
      for (const operation of OPERATIONS) {
        await expect(
          reads[operation](windowCaller, { legacy: true }),
        ).resolves.toEqual({ inProcess: true });
        for (const caller of [bridgeCaller, agentCaller]) {
          await expect(reads[operation](caller)).resolves.toEqual({
            inProcess: true,
          });
        }
      }
      expect(get).not.toHaveBeenCalled();
      expect(inProcess).toHaveBeenCalledTimes(OPERATIONS.length * 3);
    });

    it('reads in process on a build without the compiled W5 flip (the daemon does not own the records), never reaching the daemon', async () => {
      w5Compiled = false;
      for (const operation of OPERATIONS) {
        await expect(reads[operation](windowCaller)).resolves.toEqual({
          inProcess: true,
        });
      }
      await expect(
        reads['core.worktree.list'](windowCaller, { cursor: 'in-process-1' }),
      ).resolves.toEqual({ inProcess: true });
      expect(get).not.toHaveBeenCalled();
      expect(inProcess).toHaveBeenCalledTimes(OPERATIONS.length + 1);
    });

    describe('archive reads', () => {
      const workspaceId = 'ws-archive';
      const archiveId = 'archive-1';
      const identity = { projectId: workspaceId, containerId: archiveId };
      const archiveReads: Record<string, () => Promise<unknown>> = {
        'core.archive.container.list': () =>
          archiveRoute.listArchivedContainersInDaemon(
            workspaceId,
            inProcess as never,
          ),
        'core.archive.container.summaries.list': () =>
          archiveRoute.listArchivedContainerSummariesInDaemon(workspaceId),
        'core.archive.container.changes.list': () =>
          archiveRoute.listArchivedContainerChangesInDaemon(
            identity,
            inProcess as never,
          ),
        'core.archive.container.changeDiff.read': () =>
          archiveRoute.readArchivedContainerChangeDiffInDaemon(
            { ...identity, repoId: 'repo-1', filePath: 'a.ts' },
            inProcess as never,
          ),
        'core.archive.container.pullRequests.refresh': () =>
          archiveRoute.refreshArchivedPullRequestsInDaemon(
            workspaceId,
            archiveId,
            inProcess as never,
          ),
        'core.archive.workEntry.list': () =>
          archiveRoute.listArchivedWorkEntriesInDaemon(
            workspaceId,
            inProcess as never,
          ),
        'core.archive.chat.get': () =>
          archiveRoute.readArchivedChatInDaemon(
            { workspaceId, archiveId, chatId: 'chat-1', limit: 10 },
            inProcess as never,
          ),
        'core.archive.chat.tab.get': () =>
          archiveRoute.readArchivedContainerChatInDaemon(
            workspaceId,
            archiveId,
            'core.archive.chat.tab.get',
            (client) =>
              client.query('core.archive.chat.tab.get', {
                workspaceId,
                archiveId,
                chatId: 'chat-1',
              }),
          ),
        'core.archive.chat.summaries.list': () =>
          archiveRoute.readArchivedContainerChatInDaemon(
            workspaceId,
            archiveId,
            'core.archive.chat.summaries.list',
            (client) =>
              client.query('core.archive.chat.summaries.list', {
                workspaceId,
                archiveId,
              }),
          ),
      };
      const archiveOperations = Object.keys(archiveReads);

      beforeEach(() => {
        spies.push(
          jest
            .spyOn(archives, 'waitForArchivedContainerWrites')
            .mockResolvedValue(undefined),
          jest
            .spyOn(archives, 'archivedContainerChatsAreNative')
            .mockResolvedValue(true),
        );
      });

      it.each(archiveOperations)(
        'refuses %s as unavailable on a latched or unreachable daemon, with nothing read in process',
        async (operation) => {
          latched = true;
          await expect(archiveReads[operation]?.()).rejects.toMatchObject(
            unavailable,
          );
          expect(get).not.toHaveBeenCalled();
          latched = false;
          get.mockRejectedValue(
            markUnreachable(new Error('dial failed'), 'connect_timeout'),
          );
          await expect(archiveReads[operation]?.()).rejects.toMatchObject(
            unavailable,
          );
          expect(noteFallback).toHaveBeenCalledWith(
            'archive_list_reads',
            'connect_timeout',
          );
          expect(inProcess).not.toHaveBeenCalled();
        },
      );

      it.each(archiveOperations)(
        'refuses %s with a restart message when the daemon does not serve it, sending nothing and reading nothing in process',
        async (operation) => {
          const query = jest.fn();
          serve(query, []);
          const refusal: unknown = await archiveReads[operation]?.().then(
            () => null,
            (error: unknown) => error,
          );
          expect(refusal).toMatchObject(unserved);
          expect(refusal).toMatchObject({
            payload: {
              message: expect.stringContaining('Restart the app') as string,
              details: { operation },
            },
          });
          expect(query).not.toHaveBeenCalled();
          expect(inProcess).not.toHaveBeenCalled();
        },
      );

      it('answers from the daemon that serves the read', async () => {
        const answer = { workspaceId, containers: [] };
        const query = jest.fn(() => Promise.resolve(answer));
        serve(query, ['core.archive.container.list']);
        await expect(
          archiveReads['core.archive.container.list']?.(),
        ).resolves.toEqual(answer);
        expect(query).toHaveBeenCalledWith('core.archive.container.list', {
          workspaceId,
        });
        expect(inProcess).not.toHaveBeenCalled();
      });

      it("keeps an archived chat the daemon can't read and a hidden project on main's sole path during an outage", async () => {
        latched = true;
        jest
          .spyOn(archives, 'archivedContainerChatsAreNative')
          .mockResolvedValue(false);
        await expect(
          archiveReads['core.archive.chat.get']?.(),
        ).resolves.toEqual({ inProcess: true });
        await expect(
          archiveReads['core.archive.chat.tab.get']?.(),
        ).resolves.toBeNull();
        await expect(
          archiveRoute.listArchivedContainerChangesInDaemon(
            { ...identity, projectId: CODE_REVIEW_CHAT_PROJECT_ID },
            inProcess as never,
          ),
        ).resolves.toEqual({ inProcess: true });
        expect(get).not.toHaveBeenCalled();
      });
    });

    describe('workspace instruction saves', () => {
      const operation = 'core.workspace.instructions.update';
      const params = { workspaceId: 'ws-instructions', content: '# Rules\n' };
      const write = jest.fn(() => Promise.resolve());
      const recordRoutedUpdate = jest.fn();
      const instruction = jest.fn<Promise<unknown>, unknown[]>();
      let save: (caller: CanopyCallerDescriptor) => Promise<unknown>;

      function serveSaves(advertised: readonly string[]): void {
        get.mockResolvedValue({
          client: {
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (_section: string, name: string) =>
                advertised.includes(name),
            },
          },
        });
      }

      beforeEach(() => {
        write.mockClear();
        recordRoutedUpdate.mockClear();
        instruction.mockReset();
        const { instructions } = withDaemonWorkspaceInstructions(
          createCoreWorkspaceInstructionsHandlers({
            read: () => Promise.resolve(''),
            write,
            isInvalidWorkspaceId: () => false,
          }),
          recordRoutedUpdate,
        );
        save = async (caller): Promise<unknown> =>
          instructions[operation](params, {
            requestId: 'request-1',
            caller,
            metadata: {},
            signal: new AbortController().signal,
          });
      });

      it.each(['darwin', 'linux', 'win32'] as const)(
        "refuses a window's save as retryable on a latched or unreachable daemon on %s, writing nothing in process, and saves once the daemon is back",
        async (os) => {
          host = os;
          const notSaved = {
            payload: {
              kind: 'unavailable',
              message: expect.stringContaining(
                "Couldn't save workspace instructions",
              ) as string,
              retry: { kind: 'same_request' },
            },
          };
          latched = true;
          await expect(save(windowCaller)).rejects.toMatchObject(notSaved);
          expect(get).not.toHaveBeenCalled();
          latched = false;
          get.mockRejectedValue(
            markUnreachable(new Error('dial failed'), 'connect_timeout'),
          );
          await expect(save(windowCaller)).rejects.toMatchObject(notSaved);
          expect(noteFallback).toHaveBeenCalledWith(
            'workspace_instruction_writes',
            'connect_timeout',
          );
          expect(write).not.toHaveBeenCalled();
          expect(recordRoutedUpdate).not.toHaveBeenCalled();

          serveSaves([operation]);
          instruction.mockResolvedValue({});
          await expect(save(windowCaller)).resolves.toEqual({});
          expect(instruction).toHaveBeenCalledTimes(1);
          expect(instruction).toHaveBeenCalledWith(
            operation,
            params,
            expect.anything(),
          );
          expect(recordRoutedUpdate).toHaveBeenCalledTimes(1);
          expect(write).not.toHaveBeenCalled();
        },
      );

      it("refuses a window's save with a restart message when the daemon does not serve it, writing nothing in process", async () => {
        serveSaves([]);
        await expect(save(windowCaller)).rejects.toMatchObject(unserved);
        await expect(save(windowCaller)).rejects.toThrow('Restart the app');
        expect(instruction).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
      });

      it("keeps a paired device's save on main's sole path after a window's save that was never sent", async () => {
        latched = true;
        await expect(save(windowCaller)).rejects.toMatchObject(unavailable);
        await expect(save(bridgeCaller)).resolves.toEqual({});
        expect(write).toHaveBeenCalledTimes(1);
        expect(write).toHaveBeenCalledWith(
          params.workspaceId,
          params.content,
          bridgeCaller,
        );
      });

      it("holds a paired device's save while a sent window save may still land, until the daemon confirms one", async () => {
        serveSaves([operation]);
        instruction.mockRejectedValueOnce(new Error('reply lost'));
        await expect(save(windowCaller)).rejects.toMatchObject(unavailable);
        await expect(save(bridgeCaller)).rejects.toMatchObject(unavailable);
        latched = true;
        await expect(save(windowCaller)).rejects.toMatchObject(unavailable);
        await expect(save(bridgeCaller)).rejects.toMatchObject(unavailable);
        expect(write).not.toHaveBeenCalled();
        latched = false;
        instruction.mockResolvedValueOnce({});
        await expect(save(windowCaller)).resolves.toEqual({});
        await expect(save(bridgeCaller)).resolves.toEqual({});
        expect(write).toHaveBeenCalledTimes(1);
      });
    });
  });
}
