import { CanopyOperationError } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import type * as GuardedDispatch from '../../canopy-runtime/workspace-guarded-dispatch';
import {
  createDaemonBranchRenameRoute,
  registerDaemonBranchRenameRoute,
  routeWorktreeBranchRename,
} from '../daemon-worktree-branch-rename-route';
import {
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
  routeCoworkCreate,
  routeWorkEntryReorder,
} from '../daemon-worktree-settings-route';
import type * as BranchRename from '../worktree-branch-rename';

type Save = () => Promise<unknown>;

const workspaceId = 'write-refusal';
const worktreeId = 'worktree-one';
const windowCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:912',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};
const pairedCaller = remoteBridgeCaller(
  { controllerDeviceId: 'phone-912', bridgeId: 912 },
  [],
);

export function registerWorktreeWriteRefusalSuite(): void {
  describe('worktree saves never run in main while core-daemon cannot take them (CAN-9912)', () => {
    let guarded: typeof GuardedDispatch;
    let branchRename: typeof BranchRename;
    const mainWork = jest.fn(() =>
      Promise.reject(new Error('Main did the work itself.')),
    );
    const mainGit = jest.fn(() => Promise.resolve());
    const send = jest.fn(() => Promise.reject(new Error('Sent.')));
    const undo: (() => void)[] = [];

    beforeAll(async () => {
      guarded = await import('../../canopy-runtime/workspace-guarded-dispatch');
      branchRename = await import('../worktree-branch-rename');
    }, 60_000);

    beforeEach(() => {
      mainWork.mockClear();
      mainGit.mockClear();
      send.mockClear();
    });

    afterEach(() => {
      for (const restore of undo.splice(0).reverse()) restore();
    });

    function registerRoutes(options: {
      readonly platform?: 'linux' | null;
      readonly latched?: boolean;
      readonly offered?: boolean;
    }): jest.Mock {
      const session = jest.fn(() =>
        Promise.resolve({
          instruction: send,
          signal: new AbortController().signal,
          manifest: { has: (): boolean => options.offered === true },
        }),
      );
      const shared = {
        platform: options.platform === undefined ? 'linux' : options.platform,
        reachable: (): boolean => options.latched !== true,
        session,
        unreachableReason: (): null => null,
      } as const;
      undo.push(
        registerDaemonWorktreeSettingsRoute(
          createDaemonWorktreeSettingsRoute({
            ...shared,
            readWorktreeRevision: () => Promise.resolve(null),
          }),
        ),
        registerDaemonBranchRenameRoute(
          createDaemonBranchRenameRoute({
            ...shared,
            afterWrite: () => Promise.resolve(),
          }),
        ),
      );
      return session;
    }

    function guardedSaves(
      caller: CanopyCallerDescriptor,
    ): Readonly<Record<'label' | 'move' | 'plugins', Save>> {
      const commands = guarded.projectedWorkspaceGuardedCommands({
        dispatcher: { instruction: mainWork } as never,
        caller,
      });
      return {
        label: () =>
          commands.updateWorktree({
            workspaceId,
            worktreeId,
            patch: { label: 'Renamed' },
          }),
        move: () =>
          commands.moveWorktree({
            workspaceId,
            activeWorktreeId: worktreeId,
            overWorktreeId: 'worktree-two',
          }),
        plugins: () =>
          commands.updatePlugins({
            workspaceId,
            source: 'workspace_settings',
            change: {
              kind: 'setDefaults',
              defaultPluginSelections: {
                collectionIds: [],
                skillRefs: [],
                pluginRefs: [],
              },
            },
          }),
      };
    }

    const renameRequest = {
      source: 'desktop',
      workspaceId,
      worktreeId,
      newBranchName: 'renamed-branch',
    } as const;

    function windowSettingsSaves(): Readonly<Record<string, Save>> {
      return {
        ...guardedSaves(windowCaller),
        taskOrder: () =>
          routeWorkEntryReorder(workspaceId, () => mainWork(), 'reorder-key'),
        createProject: () =>
          routeCoworkCreate('Notes', windowCaller, () => mainWork(), {
            admission: {
              signal: new AbortController().signal,
              admittedRoute: null,
            },
          }),
      };
    }

    function windowSaves(): Readonly<Record<string, Save>> {
      return {
        ...windowSettingsSaves(),
        rename: () =>
          branchRename.renameWorktreeBranch(
            renameRequest,
            { renameCheckoutBranch: mainGit },
            windowCaller,
          ),
      };
    }

    async function refusals(
      saves: Readonly<Record<string, Save>>,
    ): Promise<Record<string, unknown>> {
      const seen: Record<string, unknown> = {};
      for (const [name, save] of Object.entries(saves))
        seen[name] = await save().then(
          () => 'left to main',
          (error: unknown) =>
            error instanceof CanopyOperationError
              ? `${error.payload.kind}, ${error.payload.retry.kind}`
              : String(error),
        );
      return seen;
    }

    function expectNoWork(): void {
      expect(mainWork).not.toHaveBeenCalled();
      expect(mainGit).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }

    it('refuses every window save when no route to core-daemon is registered', async () => {
      expect(await refusals(windowSaves())).toEqual({
        label: 'unavailable, same_request',
        move: 'unavailable, same_request',
        plugins: 'unavailable, same_request',
        rename: 'unavailable, same_idempotency_key',
        taskOrder: 'unavailable, after_refresh',
        createProject: 'unavailable, same_request',
      });
      expectNoWork();
    });

    it('refuses window settings saves on a system core-daemon does not run on', async () => {
      const session = registerRoutes({ platform: null, offered: true });
      expect(await refusals(windowSettingsSaves())).toEqual({
        label: 'unavailable, same_request',
        move: 'unavailable, same_request',
        plugins: 'capability_unavailable, never',
        taskOrder: 'unavailable, same_request',
        createProject: 'unavailable, same_request',
      });
      expect(session).not.toHaveBeenCalled();
      expectNoWork();
    });

    it('refuses every window save during an outage', async () => {
      const session = registerRoutes({ latched: true, offered: true });
      expect(await refusals(windowSaves())).toEqual({
        label: 'unavailable, same_request',
        move: 'unavailable, same_request',
        plugins: 'unavailable, same_idempotency_key',
        rename: 'unavailable, same_idempotency_key',
        taskOrder: 'unavailable, same_request',
        createProject: 'unavailable, same_request',
      });
      expect(session).not.toHaveBeenCalled();
      expectNoWork();
    });

    it('still saves in main when a running core-daemon does not offer the change to this app yet', async () => {
      registerRoutes({ offered: false });
      const { label, move } = guardedSaves(windowCaller);
      for (const save of [label, move])
        await expect(save()).rejects.toThrow('Main did the work itself.');
      expect(mainWork).toHaveBeenCalledTimes(2);
      await expect(
        routeWorktreeBranchRename(renameRequest, windowCaller),
      ).resolves.toBeUndefined();
      await expect(
        routeWorkEntryReorder(workspaceId, () => mainWork(), 'reorder-key'),
      ).resolves.toBeNull();
      expect(send).not.toHaveBeenCalled();
    });

    it("still saves a paired device's change in main, with or without a route", async () => {
      for (const registered of [false, true]) {
        if (registered) registerRoutes({ latched: true, offered: true });
        mainWork.mockClear();
        for (const save of Object.values(guardedSaves(pairedCaller)))
          await expect(save()).rejects.toThrow('Main did the work itself.');
        expect(mainWork).toHaveBeenCalledTimes(3);
        await expect(
          routeWorktreeBranchRename(renameRequest, pairedCaller),
        ).resolves.toBeUndefined();
        await expect(
          routeCoworkCreate('Notes', pairedCaller, () => mainWork()),
        ).resolves.toBeNull();
      }
      expect(send).not.toHaveBeenCalled();
    });
  });
}
