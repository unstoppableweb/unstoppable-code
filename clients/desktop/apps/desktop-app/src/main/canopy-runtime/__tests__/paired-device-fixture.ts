import * as electron from 'electron';
import type { BrowserWindow } from 'electron';
import { storedAttachmentsOf } from '@canopy/core-runtime/node/chat/stored-attachments';
import {
  IPC_CHANNELS,
  type ChatStateChangedEvent,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import type { DesktopCanopyRuntimeAccessors } from '../../ipc';
import { registerChatPersistenceHandlers } from '../../ipc/chat-persistence';
import { registerChatStateHandlers } from '../../ipc/chat-state';
import { registerFilePreviewHandlers } from '../../ipc/file-preview';
import { registerManagedDelegationHandlers } from '../../ipc/managed-delegation';
import { registerIpcHandler } from '../../ipc/register';
import * as workspaceRegistry from '../../lib/workspace-registry';
import * as worktreeAvailability from '../../lib/worktree-read-availability';
import * as daemonPipelineOwner from '../../pipelines/daemon-pipeline-owner';
import * as planHostedSend from '../../services/plan-hosted-send';
import * as archiveRoute from '../daemon-chat-archive-route';
import * as hostedTurnSettings from '../daemon-chat-hosted-turn-settings';
import * as chatRoute from '../daemon-chat-route';
import * as delegationRoute from '../daemon-delegation-route';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import { setDesktopCanopyRuntime } from '../desktop-runtime-access';
import { openTestBridge } from './paired-bridge-fixture';

type Snapshot = CanopyQueryResult<'core.chat.snapshot.get'>;
export type Settings = hostedTurnSettings.HostedTurnSettings;
export type Fields = Record<string, unknown>;

export const SCOPE = { projectId: 'shop', worktreeId: 'release' };
export const CHAT = { ...SCOPE, chatId: 'chat-1' };
export const WORKFLOW = {
  projectId: PIPELINE_EDITOR_PROJECT_ID,
  worktreeId: 'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
};
const DEVICE = 'controller-1-device-id';
export const AT = '2026-12-21T00:00:00.000Z';
export const FOLDER = '/data/workspaces/shop/attachments/release';
export const PAGE = {
  messages: [],
  totalMessages: 0,
  transcriptRevision: 3,
};
export const message = (id: string, extra: Fields = {}): Fields => ({
  id,
  role: 'assistant',
  timestamp: 1,
  blocks: [{ type: 'text', text: 'Hello' }],
  ...extra,
});

export interface PairedDevice {
  live: string[];
  archived: string[];
  files: string[];
  authorized: boolean;
  caller: CanopyCallerDescriptor;
  sender: { readonly id: number; readonly mainFrame: unknown };
  pushes: [string, unknown][];
  readonly handlers: ReadonlyMap<string, (...args: unknown[]) => unknown>;
  readonly daemon: jest.Mock<Promise<unknown>, [string, unknown]>;
  readonly settings: jest.Mock<Promise<Settings>, []>;
  readonly send: jest.Mock;
  readonly ownWindow: { readonly id: number; readonly send: jest.Mock };
  readonly snapshot: () => Snapshot;
  readonly invoke: (channel: string, request?: unknown) => Promise<unknown>;
  readonly pair: (kind?: DeviceKind, fullControl?: boolean) => Promise<void>;
  readonly publish: (changes: readonly Fields[], scope?: typeof SCOPE) => void;
  readonly stopEvents: () => void;
  readonly until: (done: () => boolean) => Promise<void>;
  readonly firstTab: () => Promise<PersistedChatTab>;
  readonly patched: (patch: Fields) => Fields;
  readonly patches: () => unknown[];
}

let nextBridge = 9_000;

export function describePairedDevice(
  name: string,
  cases: (device: PairedDevice) => void,
): void {
  describe(name, () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const daemon = jest.fn<Promise<unknown>, [string, unknown]>();
    const settings = jest.fn<Promise<Settings>, []>();
    const send = jest.fn(() => ({ disposition: 'dispatched' }));
    const local = jest.fn<undefined, [string, unknown]>();
    const ownWindow = {
      id: 1,
      mainFrame: {},
      isDestroyed: (): boolean => false,
      once: jest.fn(),
      removeListener: jest.fn(),
      send: local,
    };
    let bridgeWindow: BrowserWindow | null;
    let closeBridge: (() => void) | undefined;
    let unregister: (() => void) | undefined;

    let publishNow: (changes: readonly Fields[], scope: typeof SCOPE) => void;

    const row = (chatId: string): Snapshot['tabs']['items'][number] => ({
      chatId,
      title: chatId,
      kind: 'chat',
      createdAt: AT,
    });
    const snapshot = (chatId?: string): Snapshot => {
      const named = (id: string): boolean => !chatId || id === chatId;
      return {
        workspaceId: SCOPE.projectId,
        worktreeId: SCOPE.worktreeId,
        revision: 3,
        tabs: {
          activeTabId: device.live[0] ?? '',
          items: device.live.filter(named).map(row),
        },
        archives: device.archived.filter(named).map((id) => ({
          chatId: id,
          title: id,
          archivedAt: AT,
          createdAt: AT,
          turnCount: 1,
          unread: false,
          restorable: true,
        })),
        runtimeByChatId: {},
        queue: [],
      };
    };
    const invoke = async (
      channel: string,
      request?: unknown,
      from: object = device.sender,
    ): Promise<unknown> => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`${channel} is not registered`);
      const senderFrame: unknown = Reflect.get(from, 'mainFrame');
      return await handler({ sender: from, senderFrame }, request);
    };
    const pair = async (
      kind: DeviceKind = 'desktop',
      fullControl = false,
    ): Promise<void> => {
      closeBridge?.();
      nextBridge += 1;
      const { bridge, contents } = await openTestBridge({
        id: nextBridge,
        deviceId: DEVICE,
        kind,
        fullControl,
        isAuthorized: () => device.authorized,
      });
      closeBridge = (): void => bridge.destroy();
      device.sender = contents;
      bridgeWindow = bridge.window;
      device.pushes = [];
      bridge.onPush((channel, [value]) => device.pushes.push([channel, value]));
      device.caller = {
        principalId: `remote-device:${DEVICE}`,
        clientInstanceId: `remote-bridge:${String(nextBridge)}`,
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.chat.read', 'core.chat.write'],
      };
    };
    const until = async (done: () => boolean): Promise<void> => {
      for (let turn = 0; turn < 400 && !done(); turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(done()).toBe(true);
    };
    const firstTab = async (): Promise<PersistedChatTab> => {
      const state = (await invoke(IPC_CHANNELS.chatGetState, SCOPE)) as {
        tabsFile: { tabs: PersistedChatTab[] };
      };
      const [tab] = state.tabsFile.tabs;
      if (!tab) throw new Error('Expected the chat');
      return tab;
    };
    const patched = (patch: Fields): Fields => ({
      type: 'tab.metadata_patched',
      tabId: 'chat-1',
      patch,
    });
    const patches = (): unknown[] =>
      device.pushes.flatMap(([, value]) =>
        (value as ChatStateChangedEvent).changes.map((change): unknown =>
          Reflect.get(change, 'patch'),
        ),
      );

    beforeEach(async () => {
      handlers.clear();
      for (const mock of [daemon, settings, send, local]) mock.mockClear();
      daemon.mockImplementation(() => Promise.resolve(snapshot()));
      settings.mockResolvedValue({ status: 'missing' });
      device.live = ['chat-1'];
      device.archived = [];
      device.files = [];
      device.authorized = true;
      jest
        .spyOn(electron.ipcMain, 'handle')
        .mockImplementation((channel, listener) => {
          handlers.set(channel, listener as (...args: unknown[]) => unknown);
        });
      jest
        .spyOn(workspaceRegistry, 'getWorkspaceType')
        .mockReturnValue('single-repo');
      jest
        .spyOn(worktreeAvailability, 'isWorktreeObservationTarget')
        .mockResolvedValue(true);
      jest
        .spyOn(hostedTurnSettings, 'readHostedTurnSettings')
        .mockImplementation(() => settings());
      jest
        .spyOn(planHostedSend, 'pairedPlanStartRefusal')
        .mockResolvedValue(undefined);
      jest
        .spyOn(daemonPipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockResolvedValue();
      jest
        .spyOn(archiveRoute, 'routesChatArchiveReadToDaemon')
        .mockResolvedValue(true);
      const ask =
        (operation: string) =>
        (params: unknown): Promise<never> =>
          daemon(operation, params) as Promise<never>;
      jest.spyOn(chatRoute, 'daemonSession').mockResolvedValue({
        query: () =>
          Promise.resolve({
            messages: [
              {
                messageId: 'message-1',
                ...storedAttachmentsOf({ attachmentPaths: device.files }),
              },
            ],
            unknownMessageIds: [],
          }),
      } as never);
      jest
        .spyOn(delegationRoute, 'readDelegationTranscriptInDaemon')
        .mockImplementation(ask('core.managedDelegation.transcript.get'));
      jest
        .spyOn(delegationRoute, 'readDelegationTreeInDaemon')
        .mockImplementation(ask('core.managedDelegation.tree.get'));
      const reads: chatRoute.DaemonChatReads = {
        snapshot: (params) =>
          params.chatId === undefined
            ? ask('core.chat.snapshot.get')(params)
            : Promise.resolve(snapshot(params.chatId)),
        list: ask('core.chat.list'),
        transcriptPage: ask('core.chat.transcript.page'),
        transcriptBlocksPage: ask('core.chat.transcript.blocks.page'),
        transcriptSearch: ask('core.chat.transcript.search'),
      };
      const content: chatRoute.DaemonChatContentReads = {
        contentRead: ask('core.chat.content.read'),
        toolOutputRead: ask('core.chat.toolOutput.read'),
        visualRead: ask('core.chat.visual.read'),
        directoryList: ask('core.chat.directory.list'),
        sendReceipt: ask('core.chat.send.receipt'),
      };
      const runtime = createDesktopRuntime({
        chatStateReadRoute: {
          route: () => 'daemon',
          daemon: reads,
        },
        chatContentReadRoute: { route: () => 'daemon', daemon: content },
      });
      setDesktopCanopyRuntime(runtime);
      let frame: ((value: unknown) => void) | undefined;
      let current: unknown;
      let revision = 3;
      const dispatcher = Object.assign(Object.create(runtime) as object, {
        openChatEventsForLegacyIpc: (
          _params: unknown,
          { onFrame }: { onFrame: (value: unknown) => void },
        ) => {
          frame = onFrame;
          return Promise.resolve({ handle: { close: () => undefined } });
        },
        takeChatEventForLegacyIpc: () => current,
        closeChatEventsForLegacyIpc: () => undefined,
      }) as unknown as DesktopCanopyDispatcher;
      publishNow = (changes, scope): void => {
        if (!frame) throw new Error('The stream was not opened.');
        revision += 1;
        current = {
          schemaVersion: 1,
          eventId: `event-${String(revision)}`,
          occurredAt: AT,
          ...scope,
          baseRevision: revision - 1,
          revision,
          changes,
        };
        frame({ kind: 'item', cursor: 'cursor' });
      };
      const resolveCaller = (): CanopyCallerDescriptor => device.caller;
      const port = runtime.daemonChatStatePort;
      if (!port) throw new Error('Expected the daemon chat state port');
      const own = {
        isDestroyed: (): boolean => false,
        webContents: ownWindow,
      };
      unregister = registerChatStateHandlers(
        port,
        () => [own as unknown as BrowserWindow, bridgeWindow],
        { dispatcher, resolveCaller },
      );
      registerChatPersistenceHandlers(() => null, {
        dispatcher: runtime,
        resolveCaller,
      } as unknown as DesktopCanopyRuntimeAccessors);
      registerFilePreviewHandlers(runtime, resolveCaller);
      registerManagedDelegationHandlers(resolveCaller);
      registerIpcHandler(IPC_CHANNELS.chatSendMessage, send);
      await pair();
    });

    afterEach(() => {
      unregister?.();
      closeBridge?.();
      closeBridge = undefined;
      setDesktopCanopyRuntime(null);
      jest.restoreAllMocks();
    });

    const device: PairedDevice = {
      live: [],
      archived: [],
      files: [],
      authorized: true,
      caller: {
        principalId: '',
        clientInstanceId: '',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: [],
      },
      sender: ownWindow,
      pushes: [],
      handlers,
      daemon,
      settings,
      send,
      ownWindow,
      snapshot: () => snapshot(),
      invoke,
      pair,
      publish: (changes, scope = SCOPE) => publishNow(changes, scope),
      stopEvents: () => {
        unregister?.();
        unregister = undefined;
      },
      until,
      firstTab,
      patched,
      patches,
    };
    cases(device);
  });
}
