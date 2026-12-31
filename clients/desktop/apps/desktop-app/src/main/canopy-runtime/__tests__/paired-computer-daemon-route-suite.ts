import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_HOSTED_TURN_SETTING_FIELDS,
  type CanopyCallerDescriptor,
  type CanopyQueryResult,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import type { DesktopCanopyRuntimeAccessors } from '../../ipc';
import { registerActivityPanelHandlers } from '../../ipc/activity-panel';
import { registerChatPersistenceHandlers } from '../../ipc/chat-persistence';
import { registerChatStateHandlers } from '../../ipc/chat-state';
import * as ipcRegister from '../../ipc/register';
import * as backgroundTasks from '../../lib/daemon-activity-bg-tasks-route';
import * as workspaceRegistry from '../../lib/workspace-registry';
import * as daemonPipelineOwner from '../../pipelines/daemon-pipeline-owner';
import * as bridgeWindow from '../../remote-control/host/bridge-window';
import * as remoteChatCreate from '../../remote-control/host/remote-chat-create';
import { listFileTreeRoots } from '../../services/files-service';
import * as daemonArchiveRoute from '../daemon-chat-archive-route';
import * as hostedTurnSettings from '../daemon-chat-hosted-turn-settings';
import {
  admittedLifecycle,
  type DaemonChatLifecycleWrites,
} from '../daemon-chat-lifecycle-route';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import { setDesktopCanopyRuntime } from '../desktop-runtime-access';
import { PAIRED_FILE_OUTSIDE_REASON } from '../paired-create-dispatch';
import {
  answerPairedCreateOwnerRequest,
  holdPairedCreateCheck,
  type PairedCreateCheck,
} from '../paired-create-owner-responder';
import {
  PAIRED_SETTINGS_UNCHECKED_REASON,
  sendHeldPairedSettings,
} from '../paired-settings-guard';
import { REMOTE_SEND_FILE_REASON } from '../paired-file-mentions';
import {
  REMOTE_SEND_GRANT_REASON,
  setRemoteChatSendDeps,
} from '../remote-chat-command-send';
import { REMOTE_SETTINGS_REVOKED_REASON } from '../remote-chat-settings-dispatch';

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
type Routed = Parameters<DaemonChatLifecycleWrites['write']>[0];
type Written = Awaited<ReturnType<DaemonChatLifecycleWrites['write']>>;
type Command = Readonly<Record<string, unknown>> & { readonly type: string };

const SCOPE = { projectId: 'shop', worktreeId: 'release' };
const WORKFLOW = 'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b';
const LOCAL = 1;
const PAIRED = 2;
const CREATED = '2026-12-21T00:00:00.000Z';
const CHECK = 'chat.pairedCreate.check';
const DENIED = { kind: CHECK, allowed: false };
const ALLOWED = { kind: CHECK, allowed: true };
const DEVICES: readonly DeviceKind[] = ['desktop', 'browser', 'mobile'];
const CALLER: CanopyCallerDescriptor = {
  principalId: 'remote-device:controller-1',
  clientInstanceId: 'remote-bridge:2',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};
const LOCAL_CALLER: CanopyCallerDescriptor = {
  ...CALLER,
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
};
const CHOSEN = {
  title: 'New chat',
  providerType: 'codex',
  model: 'gpt-5.4',
  defaultStampModel: 'gpt-5.4',
  modelConfig: { thinkingLevel: 'high', fastMode: false },
  deferredToolsAllowed: true,
  proposalMode: 'required',
  interfaceMode: 'canopy',
  selectedRepoId: 'repo-1',
  approvalMode: 'ask',
  starter: true,
};
const CLOSE: Command = { type: 'chat.archive_tab', tabId: 'chat-1' };
const RESTORE: Command = {
  type: 'chat.restore_archive',
  archiveEntryId: 'old-chat',
};
const CREATE: Command = {
  type: 'chat.create_tab',
  tabId: 'new-chat',
  ...CHOSEN,
};
const REOPENED =
  "This chat was reopened on the host computer meanwhile, so it wasn't closed. Close it again if you still want to.";
const REVOKED = /no longer authorizes|isn't available to the paired computer/;

const refusal = new CanopyClientError({
  kind: 'permission_denied',
  message: 'The paired session may not change this chat.',
  details: { reason: 'paired_create_refused' },
  retry: { kind: 'never' },
});
const unreachable = new CanopyClientError({
  kind: 'unavailable',
  message: 'The background service is unreachable.',
  retry: { kind: 'never' },
});

export function registerPairedComputerDaemonRouteSuite(): void {
  describe('a paired device while core-daemon owns chats', () => {
    const handlers = new Map<string, Handler>();
    const snapshot = jest.fn<
      Promise<CanopyQueryResult<'core.chat.snapshot.get'>>,
      [{ chatId?: string }]
    >();
    const write = jest.fn<
      ReturnType<DaemonChatLifecycleWrites['write']>,
      Parameters<DaemonChatLifecycleWrites['write']>
    >();
    const ownerStream = jest.fn<Promise<void>, []>();
    let live: string[];
    let archived: string[];
    let device: {
      kind: DeviceKind;
      paired: boolean;
      oneWindow: boolean;
      caller: CanopyCallerDescriptor;
    };
    let answers: unknown[];
    let folder: string;
    let repo: string;
    let runtime: DesktopCanopyDispatcher;
    let unregister: () => void;

    const resolveCaller = ({
      sender,
    }: Pick<IpcMainInvokeEvent, 'sender'>): CanopyCallerDescriptor =>
      sender.id === LOCAL ? LOCAL_CALLER : device.caller;
    const invoke = (
      channel: string,
      request: unknown,
      senderId = PAIRED,
    ): Promise<unknown> => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`${channel} is not registered`);
      const event = { sender: { id: senderId } };
      return Promise.resolve(
        handler(event as unknown as IpcMainInvokeEvent, request),
      );
    };
    const press = (
      command: Command,
      commandId = 'command-1',
      senderId = PAIRED,
    ): Promise<unknown> =>
      command.type === RESTORE.type && senderId === PAIRED
        ? invoke(IPC_CHANNELS.chatRestoreArchive, {
            ...SCOPE,
            chatId: command.archiveEntryId,
          })
        : invoke(
            IPC_CHANNELS.chatCommand,
            { schemaVersion: 1, commandId, ...SCOPE, command },
            senderId,
          );
    const sent = (call = -1): Record<string, unknown> => {
      const routed = write.mock.calls.at(call)?.[0];
      if (!routed) throw new Error('Expected a command on core-daemon');
      return { ...routed.params.action };
    };
    const guardOf = (action = sent()): unknown =>
      action.pairedCreateGuardId ??
      action.pairedRestoreGuardId ??
      action.pairedCloseGuardId ??
      action.pairedSettingsGuardId;
    const chatOf = (action = sent()): unknown =>
      action.type === 'chat.mark_all_archives_read'
        ? SCOPE.worktreeId
        : (action.archiveEntryId ?? action.tabId ?? action.chatId);
    const question = async (
      asked: Record<string, unknown>,
    ): Promise<unknown> => {
      const request = {
        action: 'owner.chat.pairedCreate.check',
        phase: 'commit',
        ...SCOPE,
        ...asked,
      } as unknown as WorkerPipelineHostRequest['request'];
      const { result } = await answerPairedCreateOwnerRequest({ request });
      return result.status === 'owner' ? result.value : result;
    };
    const ask = (overrides: Record<string, unknown> = {}): Promise<unknown> =>
      question({ chatId: chatOf(), guardId: guardOf(), ...overrides });
    const apply = ({ params: { action, commandId } }: Routed): Written => {
      const change: Record<string, unknown> = { ...action };
      const id = String(chatOf(change));
      const answer = (outcome: Written['outcome']): Written => ({
        commandId,
        revision: 4,
        outcome,
        entityId: id,
      });
      if (change.type === 'chat.create_tab') live = [...live, id];
      if (change.type === 'chat.restore_archive') {
        archived = archived.filter((each) => each !== id);
        live = [...live, id];
      }
      if (
        change.type === 'chat.archive_tab' ||
        change.type === 'chat.close_tab'
      ) {
        if (!live.includes(id)) return answer('not_found');
        live = live.filter((each) => each !== id);
        archived = [...archived, id];
      }
      return answer('applied');
    };
    const saving = (between: () => void = () => undefined): void => {
      write.mockImplementation(async (routed) => {
        if (guardOf() === undefined) return apply(routed);
        if (sent().type === 'chat.create_tab')
          answers.push(await ask({ phase: 'prepare' }));
        for (const last of [false, true]) {
          if (last) between();
          const answer = await ask();
          answers.push(answer);
          if (Reflect.get(Object(answer), 'allowed')) continue;
          if (routed.operation !== 'core.chat.update') throw refusal;
          return {
            commandId: routed.params.commandId,
            revision: 3,
            outcome: 'rejected',
            reason: REMOTE_SETTINGS_REVOKED_REASON,
          };
        }
        return apply(routed);
      });
    };

    beforeEach(async () => {
      handlers.clear();
      live = ['chat-1'];
      archived = ['old-chat'];
      answers = [];
      device = {
        kind: 'desktop',
        paired: true,
        oneWindow: false,
        caller: CALLER,
      };
      folder = await realpath(await mkdtemp(join(tmpdir(), 'paired-chat-')));
      repo = join(folder, 'repo');
      await mkdir(join(repo, 'src'), { recursive: true });
      await writeFile(join(repo, 'src', 'a.md'), '# A\n', 'utf8');
      await writeFile(join(folder, 'outside.md'), 'Secret.', 'utf8');
      await symlink(join(folder, 'outside.md'), join(repo, 'linked.md'));
      await symlink(folder, join(repo, 'linked'));
      jest.mocked(listFileTreeRoots).mockResolvedValue({
        roots: [
          {
            repoId: 'repo-1',
            repoName: 'Repo',
            absolutePath: repo,
            rootKind: 'git-repo',
          },
        ],
      });
      snapshot.mockReset().mockImplementation(({ chatId }) => {
        const asked = (id: string): boolean =>
          chatId === undefined || id === chatId;
        return Promise.resolve({
          workspaceId: SCOPE.projectId,
          worktreeId: SCOPE.worktreeId,
          revision: 3,
          tabs: {
            activeTabId: live[0] ?? '',
            items: live.filter(asked).map((id) => ({
              chatId: id,
              title: id,
              kind: 'chat' as const,
              createdAt: CREATED,
            })),
          },
          archives: archived.filter(asked).map((id) => ({
            chatId: id,
            title: id,
            archivedAt: CREATED,
            createdAt: CREATED,
            turnCount: 1,
            unread: false,
            restorable: true,
          })),
          runtimeByChatId: {},
          queue: [],
        });
      });
      write.mockReset();
      ownerStream.mockReset().mockResolvedValue(undefined);
      const paired =
        <T, U>(yes: () => T, no: U) =>
        ({ id }: { readonly id: number }): T | U =>
          id === PAIRED ? yes() : no;
      jest
        .spyOn(ipcRegister, 'registerIpcHandler')
        .mockImplementation((channel, handler) => {
          handlers.set(channel, handler);
        });
      jest
        .spyOn(bridgeWindow, 'isRemoteBridgeSender')
        .mockImplementation(paired(() => true, false));
      jest
        .spyOn(bridgeWindow, 'remoteBridgeIsOneWindow')
        .mockImplementation(paired(() => device.oneWindow, false));
      jest
        .spyOn(bridgeWindow, 'remoteBridgeIsFullControl')
        .mockImplementation(paired(() => !device.oneWindow, false));
      jest
        .spyOn(bridgeWindow, 'remoteBridgeControllerKind')
        .mockImplementation(paired(() => device.kind, null));
      jest
        .spyOn(bridgeWindow, 'resolveRemoteBridgeSender')
        .mockImplementation(paired(() => 'controller-1', null));
      jest
        .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
        .mockImplementation(
          paired(() => (): boolean => device.paired, undefined),
        );
      jest
        .spyOn(daemonPipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockImplementation(() => ownerStream());
      jest
        .spyOn(remoteChatCreate, 'isOneWindowCreateTargetRegistered')
        .mockResolvedValue(true);
      jest
        .spyOn(remoteChatCreate, 'isOneWindowCreateTargetActive')
        .mockReturnValue(true);
      jest.spyOn(workspaceRegistry, 'isCoworkWorkspace').mockReturnValue(false);
      jest
        .spyOn(daemonArchiveRoute, 'routesChatArchiveReadToDaemon')
        .mockResolvedValue(true);
      jest
        .spyOn(daemonArchiveRoute, 'listChatArchivesOnDaemon')
        .mockImplementation(() =>
          Promise.resolve({
            archives: archived.map((chatId) => ({ chatId })),
          } as unknown as Awaited<
            ReturnType<typeof daemonArchiveRoute.listChatArchivesOnDaemon>
          >),
        );
      jest
        .spyOn(daemonArchiveRoute, 'readChatArchiveOnDaemon')
        .mockResolvedValue({
          tab: {
            id: 'old-chat',
            title: 'Kept title',
            createdAt: CREATED,
            messages: [
              { id: 'message-1', role: 'user', timestamp: 1, blocks: [] },
            ],
          },
        } as unknown as Awaited<
          ReturnType<typeof daemonArchiveRoute.readChatArchiveOnDaemon>
        >);
      jest
        .spyOn(hostedTurnSettings, 'readHostedTurnSettings')
        .mockResolvedValue({ status: 'missing' });
      const unused = (): Promise<never> =>
        Promise.reject(new Error('Not part of this suite.'));
      runtime = createDesktopRuntime({
        chatStateReadRoute: {
          route: () => 'daemon',
          daemon: {
            snapshot: (params) => snapshot(params),
            list: unused,
            transcriptPage: unused,
            transcriptBlocksPage: unused,
          },
        },
        chatLifecycleRoute: {
          route: () => 'daemon',
          platform: () => 'win32',
          workspaceType: () => 'single-repo',
          daemon: { write },
        },
      });
      setDesktopCanopyRuntime(runtime);
      const port = runtime.daemonChatStatePort;
      if (!port) throw new Error('Expected the daemon chat state port');
      unregister = registerChatStateHandlers(port, () => [], {
        dispatcher: runtime,
        resolveCaller,
      });
      registerChatPersistenceHandlers(() => null, {
        dispatcher: runtime,
        resolveCaller,
      } as unknown as DesktopCanopyRuntimeAccessors);
      saving();
    });
    afterEach(async () => {
      unregister();
      setDesktopCanopyRuntime(null);
      jest.mocked(listFileTreeRoots).mockReset();
      jest.restoreAllMocks();
      await rm(folder, { recursive: true, force: true });
    });

    const fileTab = (filePath = join(repo, 'src', 'a.md')): Command => ({
      type: 'chat.create_file_tab',
      tabId: 'file-tab',
      filePath,
    });
    const CHANGES: readonly (readonly [string, () => Command])[] = [
      ['a new chat', (): Command => CREATE],
      ['a file tab', (): Command => fileTab()],
      ['a restored chat', (): Command => RESTORE],
      ['a close', (): Command => CLOSE],
      [
        'the close button',
        (): Command => ({
          type: 'chat.close_tab',
          tabId: 'chat-1',
          mode: 'archive',
        }),
      ],
      [
        'a read mark',
        (): Command => ({
          type: 'chat.mark_read',
          chatId: 'chat-1',
          attentionVersion: 2,
          transcriptRevision: 5,
        }),
      ],
      [
        'the active tab',
        (): Command => ({ type: 'chat.activate_tab', tabId: 'chat-1' }),
      ],
      [
        'every archived chat read',
        (): Command => ({ type: 'chat.mark_all_archives_read' }),
      ],
    ];
    const LOSSES: readonly (readonly [string, () => void])[] = [
      ['its pairing', (): void => void (device.paired = false)],
      [
        'its write grant',
        (): void =>
          void (device.caller = { ...CALLER, grants: ['core.chat.read'] }),
      ],
      ['its full window', (): void => void (device.oneWindow = true)],
    ];

    it.each(CHANGES)(
      'saves %s only while main vouches for the device, up to the commit',
      async (what, command) => {
        const before = { live, archived };
        const withRights = (): void => {
          ({ live, archived } = before);
          answers = [];
          write.mockClear();
          Object.assign(device, {
            paired: true,
            oneWindow: false,
            caller: CALLER,
          });
        };
        for (const [lost, lose] of LOSSES) {
          const windowOnly = lost === 'its full window';
          if (windowOnly && what === 'a file tab') continue;
          withRights();
          saving(lose);
          const refused = await press(command()).then(
            (answer) => String(Reflect.get(Object(answer), 'reason')),
            (error: unknown) => String(error),
          );
          expect(refused).toMatch(REVOKED);
          expect(answers.at(-2)).toMatchObject(ALLOWED);
          expect(answers.at(-1)).toEqual(DENIED);
          expect({ live, archived }).toEqual(before);
          if (windowOnly) continue;
          await press(command(), 'late').catch(() => undefined);
          expect(write).toHaveBeenCalledTimes(1);
        }
        withRights();
        saving();
        await expect(press(command(), 'again')).resolves.toBeDefined();
        expect(answers.at(-1)).toEqual(ALLOWED);
        await expect(ask()).resolves.toEqual(DENIED);
      },
    );

    it.each(CHANGES)(
      'vouches for %s only in its own task, for its own chat and under its own ID',
      async (_what, command) => {
        write.mockImplementation(async ({ params: { commandId } }) => {
          for (const other of [
            { worktreeId: 'other' },
            { projectId: 'other' },
            { chatId: 'another-chat' },
            { guardId: `${String(guardOf())}0` },
          ])
            answers.push(await ask(other));
          return { commandId, revision: 3, outcome: 'not_found' };
        });
        await press(command()).catch(() => undefined);
        expect(answers).toEqual([DENIED, DENIED, DENIED, DENIED]);
      },
    );

    it('answers a check only for the operation it was held for', async () => {
      const held = (command: Command): PairedCreateCheck =>
        ({
          ...SCOPE,
          command,
          canCommit: () => true,
          verify: () => Promise.resolve(null),
        }) as unknown as PairedCreateCheck;
      const read: Command = { type: 'chat.mark_read', chatId: 'chat-1' };
      const settings: Command = {
        type: 'chat.patch_tab_settings',
        tabId: 'chat-1',
        patch: { planMode: false },
      };
      const restore: Command = { ...RESTORE, archiveEntryId: 'chat-1' };
      for (const [guardId, command, answer] of [
        ['paired-restore-1', CLOSE, DENIED],
        ['paired-create-1', CLOSE, DENIED],
        ['paired-close-1', restore, DENIED],
        ['paired-settings-1', read, DENIED],
        ['paired-mark-1', settings, DENIED],
        ['paired-close-1', CLOSE, ALLOWED],
        ['paired-restore-1', restore, ALLOWED],
        ['paired-mark-1', read, ALLOWED],
        ['paired-settings-1', settings, ALLOWED],
      ] as const) {
        const hold = holdPairedCreateCheck(guardId, held(command));
        try {
          await expect(
            question({ guardId, chatId: 'chat-1' }),
          ).resolves.toEqual(answer);
        } finally {
          hold.dispose();
        }
      }
      const admitted = (action: object): boolean =>
        admittedLifecycle(
          'core.chat.archive',
          {
            ...SCOPE,
            commandId: 'c',
            _meta: { idempotencyKey: 'c' },
            action,
          },
          () => 'single-repo',
          CALLER,
        ) !== undefined;
      const closeGuard = `paired-close-${'a'.repeat(64)}`;
      const restoreGuard =
        'paired-restore-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b';
      expect(admitted({ ...CLOSE, pairedCloseGuardId: closeGuard })).toBe(true);
      expect(admitted({ ...CLOSE, pairedCloseGuardId: restoreGuard })).toBe(
        false,
      );
      expect(admitted({ ...restore, pairedRestoreGuardId: closeGuard })).toBe(
        false,
      );
    });

    it('creates a chat with the choices of the device, which main answers and never names to core-daemon', async () => {
      for (const kind of DEVICES) {
        device.kind = kind;
        answers = [];
        await expect(
          press({ ...CREATE, planMode: true }, `create-${kind}`),
        ).resolves.toMatchObject({ outcome: 'applied' });
        expect(sent()).toEqual({
          type: 'chat.create_tab',
          tabId: 'new-chat',
          planMode: true,
          pairedCreateGuardId: expect.stringMatching(
            /^paired-create-[0-9a-f]{64}$/,
          ) as unknown,
        });
        expect(answers[0]).toEqual({
          ...ALLOWED,
          seed: { ...CHOSEN, activate: true },
        });
      }
    });

    it('refuses an open file outside the task without naming a path, and a file reference or guard ID of the device', async () => {
      for (const [id, path] of [
        ['absolute', join(folder, 'outside.md')],
        ['dots', `${repo}/src/../../outside.md`],
        ['link', join(repo, 'linked.md')],
        ['link-folder', join(repo, 'linked', 'outside.md')],
        ['relative', 'src/a.md'],
        ['root', repo],
      ] as const)
        await expect(press(fileTab(path), id)).resolves.toEqual({
          commandId: id,
          revision: 0,
          outcome: 'rejected',
          reason: PAIRED_FILE_OUTSIDE_REASON,
        });
      expect(PAIRED_FILE_OUTSIDE_REASON).not.toMatch(/[\\/]/);
      for (const forged of [
        { fileRef: { fileRootId: 'repo-1', relativePath: 'a.md' } },
        { pairedCreateGuardId: 'paired-create-mine' },
      ])
        await expect(press({ ...fileTab(), ...forged })).rejects.toThrow();
      expect(write).not.toHaveBeenCalled();
      await press(fileTab());
      expect(JSON.stringify(write.mock.calls[0]?.[0])).not.toContain(folder);
    });

    it('is not claimed once the grant or the pairing goes, or its file leaves the root, after its prompt is saved (row 381)', async () => {
      const mentioned = join(repo, 'src', 'a.md');
      let claimed = 0;
      let mentions: unknown;
      let beforeClaim = (): Promise<void> => Promise.resolve();
      let ran: Promise<void> | undefined;
      setRemoteChatSendDeps({
        readSettings: () =>
          Promise.resolve({
            status: 'read',
            stored: {},
            answered: CORE_CHAT_HOSTED_TURN_SETTING_FIELDS,
            unreadable: [],
          }),
        host: {
          runsInMain: () => Promise.resolve(true),
          routedToDaemon: () => Promise.resolve(undefined),
          splitLocked: () => null,
          terminalDriven: () => Promise.resolve(false),
          folderAway: () => Promise.resolve(false),
          stopsBackgroundWork: () => Promise.resolve(false),
          withStoredSendSettings: (sent) => Promise.resolve(sent),
          prepareModel: (sent) => Promise.resolve(sent),
          sentMessage: () => Promise.resolve('none'),
          mainHostedRunning: () => Promise.resolve(false),
          bridge: () => Promise.resolve({} as never),
          prepare: (request) => {
            mentions = request.fileReferences;
            const { projectId, worktreeId, chatId, userMessageId } = request;
            const turn = {
              target: { projectId, worktreeId, chatId, userMessageId },
              promptSaved: false,
              isClaimed: false,
              isReplay: false,
              wasOpened: false,
              errorStored: false,
              open: (): Promise<{ alreadyAccepted: boolean }> => {
                turn.promptSaved = true;
                return Promise.resolve({ alreadyAccepted: false });
              },
              claim: (): Promise<void> => Promise.resolve(),
              forward: (): Promise<void> => Promise.resolve(),
              settle: (): Promise<void> => Promise.resolve(),
              keepListed: (): (() => void) => (): void => undefined,
              markHandedOff: (): void => undefined,
              markPromptNotHandedOver: (): void => undefined,
            };
            return Promise.resolve({
              request,
              mainHosted: turn,
              admissionSignal: new AbortController().signal,
              openMainHosted: () => turn.open(),
              claimMainHosted: () => {
                claimed += 1;
                return Promise.resolve();
              },
              onTurnAccepted: () => undefined,
              release: () => Promise.resolve(),
            } as never);
          },
          run: (dispatch) => {
            ran = (async (): Promise<void> => {
              await dispatch.openMainHosted();
              await beforeClaim();
              await dispatch.claimMainHosted('instructions');
              dispatch.onTurnAccepted();
            })();
            return ran;
          },
        },
      });
      const losses: readonly (readonly [string, () => Promise<void>])[] = [
        [
          REMOTE_SEND_GRANT_REASON,
          (): Promise<void> => {
            device.caller = { ...CALLER, grants: ['core.chat.read'] };
            return Promise.resolve();
          },
        ],
        [
          REMOTE_SEND_GRANT_REASON,
          (): Promise<void> => {
            device.paired = false;
            return Promise.resolve();
          },
        ],
        [
          REMOTE_SEND_FILE_REASON,
          async (): Promise<void> => {
            await rm(mentioned);
            await symlink(join(folder, 'outside.md'), mentioned);
          },
        ],
      ];
      try {
        device.kind = 'browser';
        for (const [index, [reason, lose]] of losses.entries()) {
          device.caller = CALLER;
          device.paired = true;
          beforeClaim = lose;
          await expect(
            press(
              {
                type: 'chat.send_message',
                chatId: 'chat-1',
                userMessageId: `late-${String(index)}`,
                text: 'Read @src/a.md.',
                fileReferences: [
                  {
                    displayPath: 'src/a.md',
                    repoName: 'Repo',
                    file: { fileRootId: 'repo-1', relativePath: 'src/a.md' },
                  },
                ],
              },
              `send-late-${String(index)}`,
            ),
          ).resolves.toMatchObject({ outcome: 'applied', entityId: 'chat-1' });
          expect(mentions).toMatchObject([{ absolutePath: mentioned }]);
          await expect(ran).rejects.toThrow(reason);
        }
        expect(claimed).toBe(0);
      } finally {
        await ran?.catch(() => undefined);
        setRemoteChatSendDeps(null);
      }
    });

    it('keeps a one-window session from closing, restoring or opening files, and other devices from restoring', async () => {
      for (const kind of ['browser', 'mobile', 'hosted'] as const) {
        device.kind = kind;
        await expect(press(RESTORE)).rejects.toThrow(REVOKED);
      }
      device.kind = 'desktop';
      device.oneWindow = true;
      for (const command of [CLOSE, RESTORE, fileTab()])
        await expect(press(command)).rejects.toThrow();
      expect(write).not.toHaveBeenCalled();
    });

    it('keeps every device out of workflow, code review and plan chats', async () => {
      for (const [projectId, worktreeId, command] of [
        [SCOPE.projectId, WORKFLOW, CLOSE],
        [CODE_REVIEW_CHAT_PROJECT_ID, 'review-1', CLOSE],
        [PLAN_EXPLORE_CHAT_PROJECT_ID, 'plan-1', CLOSE],
        [
          PIPELINE_EDITOR_PROJECT_ID,
          WORKFLOW,
          { type: 'chat.mark_read', chatId: 'chat-1' },
        ],
      ] as const)
        await expect(
          invoke(IPC_CHANNELS.chatCommand, {
            schemaVersion: 1,
            commandId: `outside-${projectId}`,
            projectId,
            worktreeId,
            command,
          }),
        ).resolves.toMatchObject({ outcome: 'rejected' });
      expect(write).not.toHaveBeenCalled();
    });

    it('restores only an archived chat of the task, and answers without its provider session', async () => {
      const restore = (request: object): Promise<unknown> =>
        invoke(IPC_CHANNELS.chatRestoreArchive, {
          ...SCOPE,
          chatId: 'old-chat',
          ...request,
        });
      for (const request of [
        { chatId: 'chat-1' },
        { chatId: 'missing' },
        { worktreeId: 'other' },
      ])
        await expect(restore(request)).rejects.toThrow(REVOKED);
      expect(write).not.toHaveBeenCalled();
      jest.spyOn(runtime, 'queryChatStateForLegacyIpc').mockImplementation(() =>
        Promise.resolve({
          legacyResult: {
            ...SCOPE,
            tabsFile: {
              version: 1,
              activeTabId: 'old-chat',
              tabs: ['chat-1', 'old-chat'].map((id) => ({
                id,
                title: id,
                createdAt: CREATED,
                messages: [],
                sdkSessionId: 'secret-session',
              })),
            },
          },
        } as unknown as Awaited<
          ReturnType<DesktopCanopyDispatcher['queryChatStateForLegacyIpc']>
        >),
      );
      const answer = await restore({});
      expect(answer).toMatchObject({ tab: { id: 'old-chat' } });
      expect(JSON.stringify(answer)).not.toContain('secret-session');
    });

    it('tells a restore whose answer was lost by whether the chat is back, and nothing once unpaired', async () => {
      write.mockImplementationOnce((routed) => {
        apply(routed);
        return Promise.reject(new CanopyOutcomeUnknownError());
      });
      await expect(press(RESTORE)).resolves.toMatchObject({
        tab: { id: 'old-chat' },
      });
      live = ['chat-1'];
      archived = ['old-chat'];
      write.mockRejectedValueOnce(new CanopyOutcomeUnknownError());
      await expect(press(RESTORE)).rejects.toThrow();
      write.mockImplementationOnce((routed) => {
        device.paired = false;
        return Promise.resolve(apply(routed));
      });
      await expect(press(RESTORE)).rejects.toThrow(REVOKED);
    });

    it.each([
      ['create', CREATE],
      ['close', CLOSE],
    ])(
      'sends a %s again under the same command and guard ID after a lost answer',
      async (_what, command) => {
        write.mockRejectedValueOnce(new CanopyOutcomeUnknownError());
        await press(command).catch(() => undefined);
        write.mockImplementationOnce(({ params: { commandId } }) =>
          Promise.resolve({
            commandId,
            revision: 4,
            outcome: 'already_applied',
          }),
        );
        await expect(press(command)).resolves.toMatchObject({
          outcome: 'already_applied',
        });
        expect(sent(1)).toEqual(sent(0));
        expect(write.mock.calls[1]?.[0].params.commandId).toBe(
          write.mock.calls[0]?.[0].params.commandId,
        );
      },
    );

    it('leaves a chat open that this computer reopened while the close of the device waited', async () => {
      let reconnect = (): void => undefined;
      ownerStream.mockReturnValue(
        new Promise((resolve) => {
          reconnect = resolve;
        }),
      );
      const closing = press(CLOSE);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(write).not.toHaveBeenCalled();
      for (const [id, command] of [
        ['own-close', CLOSE],
        ['own-reopen', { ...RESTORE, archiveEntryId: 'chat-1' }],
      ] as const)
        await expect(press(command, id, LOCAL)).resolves.toMatchObject({
          outcome: 'applied',
        });
      reconnect();
      await expect(closing).resolves.toMatchObject({
        outcome: 'rejected',
        reason: REOPENED,
      });
      expect(live).toEqual(['chat-1']);
    });

    it('never saves a settings change on a core-daemon that cannot check the pairing', async () => {
      const send = jest.fn().mockRejectedValue(
        new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'Not served.',
          details: {
            reason: 'unsupported',
            unsupported: ['action.pairedSettingsGuardId'],
          },
          retry: { kind: 'never' },
        }),
      );
      await expect(
        sendHeldPairedSettings(
          {
            ...SCOPE,
            commandId: 'settings-1',
            command: {
              type: 'chat.patch_tab_settings',
              tabId: 'chat-1',
              patch: { modelConfig: { thinkingLevel: 'high' } },
            },
          },
          () => true,
          send,
        ),
      ).resolves.toMatchObject({
        outcome: 'rejected',
        reason: PAIRED_SETTINGS_UNCHECKED_REASON,
      });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('reads stored output of a live chat only, asked of core-daemon before and after the read', async () => {
      const content = jest.fn<Promise<unknown>, []>();
      const page = { text: 'page', byteLength: 100_000, nextOffset: 4 };
      content.mockResolvedValue(page);
      unregister();
      unregister = registerChatStateHandlers(
        {} as unknown as Parameters<typeof registerChatStateHandlers>[0],
        () => [],
        {
          dispatcher: {
            queryChatToolOutputForLegacyIpc: async () => ({
              legacyResult: await content(),
            }),
            closeChatEventsForLegacyIpc: () => undefined,
          } as unknown as DesktopCanopyDispatcher,
          resolveCaller,
        },
      );
      const sha256 = 'a'.repeat(64);
      const read = (chatId = 'chat-1'): Promise<unknown> =>
        invoke(IPC_CHANNELS.chatReadToolOutput, {
          ...SCOPE,
          chatId,
          messageId: 'message-1',
          toolUseId: 'tool-1',
          requestId: 'read-1',
          reference: {
            version: 1,
            artifactId: `sha256-v1-${sha256}`,
            byteLength: 100_000,
            sha256,
            encoding: 'utf-8',
            mediaType: 'text/plain',
          },
          offset: 0,
          limit: 4096,
        });
      await expect(read()).resolves.toEqual(page);
      expect(snapshot).toHaveBeenCalledTimes(2);
      content.mockClear();
      await expect(read('chat-2')).rejects.toThrow(/unavailable/);
      snapshot.mockRejectedValueOnce(unreachable);
      await expect(read()).rejects.toThrow(/unavailable/);
      expect(content).not.toHaveBeenCalled();
      content.mockImplementationOnce(() => {
        live = [];
        return Promise.resolve(page);
      });
      await expect(read()).rejects.toThrow(/unavailable/);
    });

    it('keeps background output of a workflow on this computer, even under full control', async () => {
      const output = jest
        .spyOn(backgroundTasks, 'readTaskOutputInDaemon')
        .mockResolvedValue({
          status: 'ok',
          lines: ['local output'],
          nextOffset: 12,
          reset: false,
          truncated: false,
          done: true,
        });
      registerActivityPanelHandlers(() => null, {
        dispatcher: {} as unknown as DesktopCanopyDispatcher,
        resolveCaller,
      });
      const request = {
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: WORKFLOW,
        chatId: 'chat-1',
        taskId: 'task-1',
      };
      for (const oneWindow of [true, false]) {
        device.oneWindow = oneWindow;
        await expect(
          invoke(IPC_CHANNELS.activityReadTaskOutput, request),
        ).resolves.toEqual({ status: 'not_found' });
      }
      expect(output).not.toHaveBeenCalled();
      await expect(
        invoke(IPC_CHANNELS.activityReadTaskOutput, request, LOCAL),
      ).resolves.toMatchObject({ lines: ['local output'] });
    });

    it('decides a pairing check again when its answer was lost with the owner session, and never replays an old yes', async () => {
      interface Frame {
        readonly kind: 'item';
        readonly cursor: string;
        readonly item: unknown;
      }
      interface Session {
        readonly signal: AbortSignal;
        onFrame?: (frame: Frame) => void;
        readonly openStream: (
          name: string,
          params: unknown,
          options: { onFrame: (frame: Frame) => void },
        ) => Promise<{ close: () => void }>;
        readonly instruction: (
          name: string,
          params: { requestId?: string; result?: unknown },
        ) => Promise<unknown>;
      }
      let current: Session;
      let losses = 1;
      const told: unknown[] = [];
      const openSession = (): Session => {
        const controller = new AbortController();
        const session: Session = {
          signal: controller.signal,
          openStream: (_name, _params, { onFrame }) => {
            session.onFrame = onFrame;
            return Promise.resolve({ close: (): void => undefined });
          },
          instruction: (name, { requestId, result }) => {
            if (name !== 'worker.pipeline.hostRequest.respond' || !requestId)
              return Promise.resolve({});
            if (losses === 0) {
              told.push(result);
              return Promise.resolve({ status: 'settled' });
            }
            losses -= 1;
            device.paired = false;
            current = openSession();
            controller.abort();
            return Promise.reject(new Error('The session dropped.'));
          },
        };
        return session;
      };
      const first = openSession();
      current = first;
      jest.restoreAllMocks();
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../electron-daemon-owner', () => ({
          getDaemonPipelineOwnerClient: (): Promise<Session> =>
            Promise.resolve(current),
          disposeDaemonPipelineOwner: (): Promise<void> => Promise.resolve(),
          ensureDaemonAgentOwnerSettlement: (): Promise<void> =>
            Promise.resolve(),
          isDaemonOwnerUnavailable: (): boolean => false,
        }));
        const owner = await import('../../pipelines/daemon-pipeline-owner');
        const responder = await import('../paired-create-owner-responder');
        try {
          await owner.ensureDaemonPipelineOwnerSettlement();
          owner.setDaemonPipelineOwnerScopeHandler(
            'core:chat-paired-create',
            responder.answerPairedCreateOwnerRequest,
          );
          responder.holdPairedCreateCheck('paired-restore-1', {
            ...SCOPE,
            command: {
              type: 'chat.restore_archive',
              archiveEntryId: 'old-chat',
            },
            canCommit: () => device.paired,
            verify: () => Promise.resolve(null),
          });
          first.onFrame?.({
            kind: 'item',
            cursor: 'ask-1',
            item: {
              requestId: 'ask-1',
              executionId: 'core:chat-paired-create',
              jobId: '_owner',
              stepId: '_owner',
              childExecutionId: null,
              attempt: 0,
              iteration: 0,
              owner: null,
              deadlineAt: new Date(Date.now() + 60_000).toISOString(),
              request: {
                action: 'owner.chat.pairedCreate.check',
                phase: 'commit',
                ...SCOPE,
                chatId: 'old-chat',
                guardId: 'paired-restore-1',
              },
            },
          });
          for (let tries = 0; tries < 400 && told.length === 0; tries += 1)
            await new Promise((resolve) => setTimeout(resolve, 5));
          expect(losses).toBe(0);
          expect(told).toEqual([{ status: 'owner', value: DENIED }]);
        } finally {
          await owner.disposeDaemonPipelineOwnerSettlement();
          jest.dontMock('../electron-daemon-owner');
        }
      });
    });
  });
}
