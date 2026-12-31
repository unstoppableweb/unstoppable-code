import { CanopyClientError } from '@canopy/core-client';
import * as corePlatform from '@canopy/core-platform';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import {
  CORE_INITIATED_WORK_SOURCE_BINDING_PENDING,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreInitiatedWorkSourceGetResult,
  type CoreInitiatedWorkSourceListResult,
} from '@canopy/protocol/canopy-core';
import { withDaemonHookSourceRead } from '../../lib/daemon-hook-source-route';
import * as workspacePersistence from '../../lib/workspace-persistence';
import * as pluginResolution from '../../plugins/shareable-plugin-resolution';
import * as hooksService from '../../services/hooks-service';
import { createCoreInitiatedWorkHookRunAdapter } from '../core-initiated-work-hook-run-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import * as daemonAccess from '../electron-daemon-access';
import { markUnreachable } from '../electron-daemon-connection';
import * as daemonHealth from '../electron-daemon-health';

const scope = { workspaceId: 'project-one', worktreeId: 'worktree-one' };
const target = { kind: 'project' as const, ...scope };
const TRIGGER = 'worktree_created';

const windowCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};
const pairedCaller: CanopyCallerDescriptor = {
  ...windowCaller,
  principalId: 'remote-device:device-1',
  clientInstanceId: 'remote-bridge:7',
};

const contextOf = (caller: CanopyCallerDescriptor): CanopyHandlerContext => ({
  requestId: 'request-one',
  caller,
  metadata: { idempotencyKey: 'key-one' },
  signal: new AbortController().signal,
});

const refusedWith = (
  payload: Pick<CanopyErrorPayload, 'kind' | 'code'>,
): CanopyClientError =>
  new CanopyClientError({
    message: 'The operation failed.',
    retry: { kind: 'never' },
    ...payload,
  });

const UNAVAILABLE = {
  payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
};

const sourceOf = (
  actions: CoreInitiatedWorkSourceGetResult['effectiveActions'],
): CoreInitiatedWorkSourceGetResult => ({
  sourceKind: 'hook',
  triggerName: TRIGGER,
  effectiveActions: actions,
  layers: [{ sourceKey: 'local-override', status: 'active', actions }],
});
const sourcesOf = (
  actions: CoreInitiatedWorkSourceGetResult['effectiveActions'],
): CoreInitiatedWorkSourceListResult => ({
  sources: [
    {
      sourceKind: 'hook',
      triggerName: TRIGGER,
      origin: 'local-override',
      actions,
    },
  ],
});
const readable = [{ type: 'command' as const, command: 'true' }];
const unreadable = [{ type: 'chat' as const }];

export function registerHookDaemonOutageSuite(): void {
  describe('project hooks while core-daemon cannot answer (CAN-9912)', () => {
    let latched: boolean;
    let offered: boolean;
    let connect: () => Promise<void>;
    let answer: jest.Mock<Promise<unknown>, unknown[]>;
    let mainConfigRead: jest.SpyInstance;
    let mainStop: jest.SpyInstance;
    const mainGet = jest.fn<
      Promise<CoreInitiatedWorkSourceGetResult>,
      unknown[]
    >();
    const mainList = jest.fn<
      Promise<CoreInitiatedWorkSourceListResult>,
      unknown[]
    >();

    beforeEach(() => {
      latched = false;
      offered = true;
      connect = (): Promise<void> => Promise.resolve();
      answer = jest.fn<Promise<unknown>, unknown[]>();
      mainGet.mockReset().mockResolvedValue(sourceOf(null));
      mainList.mockReset().mockResolvedValue(sourcesOf(null));
      const client = {
        manifest: { has: (): boolean => offered },
        signal: new AbortController().signal,
        query: answer,
        instruction: answer,
      };
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
        isLatched: (): boolean => latched,
        setConsumerEnabled: (): void => undefined,
        noteFallback: (): void => undefined,
      } as unknown as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'authority-one',
          canonicalDataRoot: '/data',
        });
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: async (): Promise<unknown> => {
          await connect();
          return { client };
        },
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      jest
        .spyOn(pluginResolution, 'loadShareablePluginCatalog')
        .mockResolvedValue({
          skills: [],
          marketplaces: [],
        });
      mainConfigRead = jest
        .spyOn(workspacePersistence, 'readWorkspaceConfig')
        .mockRejectedValue(new Error('Main read the hooks itself.'));
      mainStop = jest.spyOn(hooksService, 'cancelHook').mockResolvedValue(null);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    const unsupportedSystem = (): void => {
      jest
        .spyOn(corePlatform, 'hostPlatformOperatingSystem')
        .mockImplementation(() => {
          throw new Error('Unsupported system.');
        });
    };
    const unreachable = (): void => {
      connect = (): Promise<void> =>
        Promise.reject(
          markUnreachable(new Error('No answer.'), 'connect_timeout'),
        );
    };

    const inspect = async (): Promise<unknown> =>
      createCoreInitiatedWorkHookRunAdapter().queries[
        'core.initiatedWork.hookRun.inspectChatPluginDependencies'
      ](scope, contextOf(windowCaller));

    const sources = (
      caller: CanopyCallerDescriptor,
    ): {
      get: () => Promise<unknown>;
      list: () => Promise<unknown>;
    } => {
      const { queries } = withDaemonHookSourceRead({
        queries: {
          'core.initiatedWork.source.get': mainGet,
          'core.initiatedWork.source.list': mainList,
        },
      });
      return {
        get: async () =>
          queries['core.initiatedWork.source.get'](
            { sourceKind: 'hook', target, triggerName: TRIGGER },
            contextOf(caller),
          ),
        list: async () =>
          queries['core.initiatedWork.source.list'](
            { sourceKind: 'hook', target },
            contextOf(caller),
          ),
      };
    };

    it.each<[string, () => void]>([
      ['is held as down', (): void => void (latched = true)],
      ['cannot be reached', unreachable],
      ['does not list the check', (): void => void (offered = false)],
      [
        'says it cannot serve the check',
        (): void =>
          void answer.mockRejectedValue(
            refusedWith({ kind: 'capability_unavailable' }),
          ),
      ],
      ['cannot run on this system', unsupportedSystem],
    ])(
      'the missing plugin check asks to try again when core-daemon %s',
      async (_name, arrange) => {
        arrange();
        await expect(inspect()).rejects.toMatchObject(UNAVAILABLE);
        expect(mainConfigRead).not.toHaveBeenCalled();
      },
    );

    it('the missing plugin check passes on a failure core-daemon had, and its answer', async () => {
      answer.mockRejectedValueOnce(refusedWith({ kind: 'internal' }));
      await expect(inspect()).rejects.toMatchObject({
        payload: { kind: 'internal' },
      });
      answer.mockResolvedValueOnce({ items: [] });
      await expect(inspect()).resolves.toEqual({ items: [] });
      expect(answer).toHaveBeenCalledTimes(2);
      expect(mainConfigRead).not.toHaveBeenCalled();
    });

    it.each<[string, () => void]>([
      ['is held as down', (): void => void (latched = true)],
      ['cannot be reached', unreachable],
      ['cannot run on this system', unsupportedSystem],
    ])(
      "a window's hook sources ask to try again when core-daemon %s",
      async (_name, arrange) => {
        arrange();
        const { get, list } = sources(windowCaller);
        await expect(get()).rejects.toMatchObject(UNAVAILABLE);
        await expect(list()).rejects.toMatchObject(UNAVAILABLE);
        expect(mainGet).not.toHaveBeenCalled();
        expect(mainList).not.toHaveBeenCalled();
      },
    );

    it('hook sources this app cannot read are refused, not shown without the unknown action', async () => {
      const { get, list } = sources(windowCaller);
      answer.mockResolvedValueOnce(sourceOf(unreadable));
      await expect(get()).rejects.toMatchObject(UNAVAILABLE);
      answer.mockResolvedValueOnce(sourcesOf(unreadable));
      await expect(list()).rejects.toMatchObject(UNAVAILABLE);
      expect(mainGet).not.toHaveBeenCalled();
      expect(mainList).not.toHaveBeenCalled();
    });

    it("main still names a broken config file, binds an organization's hooks once and answers a paired device", async () => {
      const own = sources(windowCaller);
      answer.mockRejectedValueOnce(refusedWith({ kind: 'internal' }));
      await expect(own.get()).resolves.toEqual(sourceOf(null));
      expect(mainGet).toHaveBeenCalledTimes(1);

      answer
        .mockRejectedValueOnce(
          refusedWith({
            kind: 'failed_precondition',
            code: CORE_INITIATED_WORK_SOURCE_BINDING_PENDING,
          }),
        )
        .mockResolvedValueOnce(sourcesOf(readable));
      await expect(own.list()).resolves.toEqual(sourcesOf(readable));
      expect(mainList).toHaveBeenCalledTimes(1);

      latched = true;
      const paired = sources(pairedCaller);
      await expect(paired.get()).resolves.toEqual(sourceOf(null));
      await expect(paired.list()).resolves.toEqual(sourcesOf(null));
    });

    it("Stop still cancels main's queued run once when core-daemon is down, and asks to try again", async () => {
      latched = true;
      const stop = async (): Promise<unknown> =>
        createCoreInitiatedWorkHookRunAdapter().instructions[
          'core.initiatedWork.hookRun.stop'
        ](
          {
            ...scope,
            hookKey: `project:${TRIGGER}`,
            _meta: { idempotencyKey: 'key-one' },
          },
          contextOf(windowCaller),
        );
      await expect(stop()).rejects.toMatchObject(UNAVAILABLE);
      expect(mainStop).toHaveBeenCalledTimes(1);
      expect(mainStop).toHaveBeenCalledWith({
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        hookKey: `project:${TRIGGER}`,
      });
      expect(answer).not.toHaveBeenCalled();
    });
  });
}
