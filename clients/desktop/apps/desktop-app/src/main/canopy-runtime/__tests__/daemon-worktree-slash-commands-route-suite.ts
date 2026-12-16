import type * as CoreRuntimeModule from '@canopy/core-runtime';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type * as SlashRouteModule from '../daemon-worktree-slash-commands-route';
import type * as WorktreeAccessModule from '../electron-daemon-worktree-access';
import type * as WorkspaceRegistryModule from '../../lib/workspace-registry';
import type * as PathsModule from '../../lib/paths';

// CAN-8398 M1: editor:list-slash-commands reads core.worktree.slashCommands.list.
export function registerSlashCommandsRouteSuite(): void {
  describe('editor:list-slash-commands reads core.worktree.slashCommands.list (CAN-8398)', () => {
    const OP = 'core.worktree.slashCommands.list';
    const params = { workspaceId: 'proj-1', worktreeId: 'wt-1' };
    const saved = {
      discovered: true,
      providerType: 'claude',
      commands: [{ name: 'review', description: 'Review the diff' }],
    };
    const local = {
      discovered: true,
      commands: [{ name: 'in-process', description: 'x' }],
    };
    let route: typeof SlashRouteModule;
    let access: typeof WorktreeAccessModule;
    let registry: typeof WorkspaceRegistryModule;
    let paths: typeof PathsModule;
    // The route's own registry copy: its refusal check is by class.
    let CanopyOperationError: typeof CoreRuntimeModule.CanopyOperationError;
    let failClosed: jest.SpyInstance;
    let cowork: jest.SpyInstance;
    const spies: jest.SpyInstance[] = [];

    beforeAll(async () => {
      await jest.isolateModulesAsync(async () => {
        access = await import('../electron-daemon-worktree-access');
        registry = await import('../../lib/workspace-registry');
        paths = await import('../../lib/paths');
        route = await import('../daemon-worktree-slash-commands-route');
        ({ CanopyOperationError } = await import('@canopy/core-runtime'));
      });
    });

    beforeEach(() => {
      failClosed = jest.spyOn(access, 'onDaemonSharedFailClosed');
      cowork = jest.spyOn(registry, 'isCoworkWorkspace').mockReturnValue(false);
      spies.push(
        failClosed,
        cowork,
        jest.spyOn(paths, 'isAppManagedChatWorkspace').mockReturnValue(false),
      );
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    it('reads a code workspace on the daemon with ids only', async () => {
      const query = jest.fn<Promise<unknown>, [string, unknown]>();
      query.mockResolvedValue(saved);
      failClosed.mockImplementation(
        (_op: string, send: (session: { query: typeof query }) => unknown) =>
          Promise.resolve(send({ query })),
      );
      const inProcess = jest.fn(() => Promise.resolve(local));
      await expect(
        route.listWorktreeSlashCommandsInDaemon(params, inProcess),
      ).resolves.toEqual(saved);
      expect(failClosed).toHaveBeenCalledWith(OP, expect.any(Function));
      expect(query).toHaveBeenCalledWith(OP, params);
      expect(inProcess).not.toHaveBeenCalled();
    });

    it('keeps app-managed and cowork workspaces in process', async () => {
      const inProcess = jest.fn(() => Promise.resolve(local));
      await expect(
        route.listWorktreeSlashCommandsInDaemon(
          { workspaceId: STANDALONE_CHAT_PROJECT_ID, worktreeId: 'wt-1' },
          inProcess,
        ),
      ).resolves.toEqual(local);
      cowork.mockReturnValue(true);
      await expect(
        route.listWorktreeSlashCommandsInDaemon(params, inProcess),
      ).resolves.toEqual(local);
      expect(failClosed).not.toHaveBeenCalled();
    });

    it('reads in process when the daemon does not serve the read', async () => {
      failClosed.mockResolvedValue(null);
      const inProcess = jest.fn(() => Promise.resolve(local));
      await expect(
        route.listWorktreeSlashCommandsInDaemon(params, inProcess),
      ).resolves.toEqual(local);
    });

    it('fails closed on an outage and reads any other refusal as nothing saved', async () => {
      const inProcess = jest.fn(() => Promise.resolve(local));
      const unavailable = new CanopyOperationError({
        kind: 'unavailable',
        message: 'down',
        retry: { kind: 'same_request' },
      });
      failClosed.mockRejectedValueOnce(unavailable);
      await expect(
        route.listWorktreeSlashCommandsInDaemon(params, inProcess),
      ).rejects.toBe(unavailable);
      failClosed.mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'unsupported',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        route.listWorktreeSlashCommandsInDaemon(params, inProcess),
      ).resolves.toEqual({ discovered: false, commands: [] });
      expect(inProcess).not.toHaveBeenCalled();
    });
  });
}
