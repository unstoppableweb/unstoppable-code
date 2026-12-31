import type {
  ChatCommandExecutionOptions,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import {
  CoreChatQueueEntryCancelParamsSchema,
  CoreChatQueueEntryForceParamsSchema,
  CoreChatQueueEntryUpdateParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import * as bridgeWindow from '../../remote-control/host/bridge-window';
import { ChatSendAuthorizationRevokedError } from '../../services/chat-dispatch-authorization';
import { withLegacyChatMessageCommand } from '../core-chat-message-command-adapter';
import { routeChatLiveTurnInstructions } from '../daemon-chat-live-turns-route';
import { projectQueueEdit } from '../../ipc/chat-queue-projections';
import {
  routeChatQueueInstructions,
  withReadableEditBilling,
} from '../daemon-chat-queue-route';
import { releaseDaemonRemoteHolds } from '../remote-queue-actor';

const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const ROW = { chatId: 'chat-1', queuedMessageId: 'queue-1' };
const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-main-chat',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
};
const HOSTED: CanopyCallerDescriptor = {
  ...WINDOW,
  principalId: 'remote-device:root-1',
  clientInstanceId: 'hosted-session:session-1',
};
const BRIDGE = { controllerDeviceId: 'phone-1', bridgeId: 77 };
const CANCEL = [
  'cancel',
  { type: 'chat.cancel_queued_message', ...ROW },
  {},
] as const;
const EDIT = [
  'update',
  { type: 'chat.edit_queued_message', ...ROW, text: 'Edited' },
  { mutation: { kind: 'edit', text: 'Edited' } },
] as const;
const STEER = [
  'update',
  { type: 'chat.steer_queued_message', ...ROW },
  { mutation: { kind: 'steer' } },
] as const;
const FORCE = [
  'force',
  { type: 'chat.force_queued_message', ...ROW },
  {},
] as const;
const LOCK = [
  'update',
  { type: 'chat.set_queued_message_edit_lock', ...ROW, locked: true },
  { mutation: { kind: 'lock', locked: true } },
] as const;
const CHANGES = [CANCEL, EDIT, STEER, FORCE] as const;
type Change = (typeof CHANGES)[number] | typeof LOCK;
type Sent = ReturnType<typeof CoreChatQueueEntryUpdateParamsSchema.parse>;
type Answer = (params: Sent) => Promise<ChatCommandResult>;
type Press = (
  change: Change,
  options?: ChatCommandExecutionOptions,
  from?: {
    readonly origin?: 'portal';
    readonly caller?: CanopyCallerDescriptor;
    readonly scope?: typeof SCOPE;
  },
) => Promise<unknown>;

let commands = 0;

function queueOnDaemon(): {
  readonly sent: Sent[];
  readonly inMain: jest.Mock;
  readonly answer: (next: Answer) => void;
  readonly press: Press;
} {
  const sent: Sent[] = [];
  const applied: Answer = ({ commandId }) =>
    Promise.resolve({ commandId, revision: 9, outcome: 'applied' });
  let next = applied;
  const take = (
    params: unknown,
    schema: { parse: (value: unknown) => unknown },
  ): Promise<never> => {
    const parsed = schema.parse(params) as Sent;
    sent.push(parsed);
    const answer = next;
    next = applied;
    return answer(parsed) as Promise<never>;
  };
  const inMain = jest.fn(() => Promise.reject(new Error('Ran in main')));
  const onDaemon = {
    route: () => 'daemon' as const,
    platform: () => 'linux' as const,
  };
  const routed = {
    ...routeChatQueueInstructions(
      {
        'core.chat.queue.entry.cancel': inMain as never,
        'core.chat.queue.entry.update': inMain as never,
      },
      (_scope, write) => write(),
      {
        ...onDaemon,
        daemon: {
          cancel: (params, attempt) => {
            attempt.markReached();
            return take(params, CoreChatQueueEntryCancelParamsSchema);
          },
          update: (params, attempt) => {
            attempt.markReached();
            return take(params, CoreChatQueueEntryUpdateParamsSchema);
          },
        },
      },
    ),
    ...routeChatLiveTurnInstructions(
      { 'core.chat.queue.entry.force': inMain as never },
      (_scope, write) => write(),
      () => Promise.resolve(undefined),
      {
        ...onDaemon,
        session: () =>
          Promise.resolve({
            instruction: (_name: string, params: unknown) =>
              take(params, CoreChatQueueEntryForceParamsSchema),
          } as never),
      },
    ),
  } as unknown as Record<
    string,
    (params: unknown, context: unknown) => Promise<unknown>
  >;
  const press: Press = (
    [operation, command, fields],
    options,
    { origin, caller = WINDOW, scope = SCOPE } = {},
  ) => {
    const handler = routed[`core.chat.queue.entry.${operation}`];
    if (!handler) throw new Error('Expected the queue route');
    const commandId = `remote-queue-${(commands += 1)}`;
    return withLegacyChatMessageCommand(
      {
        schemaVersion: 1,
        commandId,
        ...scope,
        ...(origin && { origin }),
        command,
      },
      () =>
        handler(
          {
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
            },
            commandId,
            chatId: ROW.chatId,
            entryId: ROW.queuedMessageId,
            ...fields,
            _meta: { idempotencyKey: commandId },
          },
          {
            caller,
            metadata: { idempotencyKey: commandId },
            requestId: commandId,
            signal: new AbortController().signal,
          },
        ),
      undefined,
      options,
    );
  };
  return {
    sent,
    inMain,
    answer: (value) => {
      next = value;
    },
    press,
  };
}

export function registerRemoteQueueChangesSuite(): void {
  describe("another computer's queue changes on core-daemon (CAN-9910 row 304)", () => {
    let paired = true;
    const guard = (): boolean => paired;
    const device = (
      remoteHoldOwner = 'remote-session:1',
    ): ChatCommandExecutionOptions => ({
      canCommitSend: guard,
      remoteInput: true,
      remoteSenderLabel: 'Phone',
      remoteHoldOwner,
    });

    beforeEach(() => {
      paired = true;
      jest
        .spyOn(bridgeWindow, 'remoteBridgeOfGuard')
        .mockImplementation((check) => (check === guard ? BRIDGE : undefined));
      jest
        .spyOn(bridgeWindow, 'resolveRemoteBridgeSender')
        .mockImplementation(({ id }) =>
          id === BRIDGE.bridgeId ? BRIDGE.controllerDeviceId : null,
        );
      jest
        .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
        .mockImplementation(({ id }) =>
          id === BRIDGE.bridgeId ? guard : undefined,
        );
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it("sends each of a paired device's queue changes with its device, name and edit hold owner", async () => {
      const { sent, press, inMain } = queueOnDaemon();
      for (const change of CHANGES) await press(change, device());
      expect(sent).toHaveLength(CHANGES.length);
      for (const params of sent)
        expect(params.remoteActor).toEqual({
          bridge: { ...BRIDGE, ownerInstance: expect.any(String) as string },
          holdOwner: 'remote-session:1',
          senderLabel: 'Phone',
        });
      await press(EDIT);
      expect(sent[CHANGES.length]?.remoteActor).toBeUndefined();
      expect(inMain).not.toHaveBeenCalled();
    });

    it("states what this computer's composer showed with its own edit alone, and only to a core-daemon that reads it (CAN-6997)", async () => {
      const editBilling = {
        from: 'composer' as const,
        displayed: 'ai_credits' as const,
        choice: { kind: 'default' as const },
      };
      const { sent, press, inMain } = queueOnDaemon();
      await projectQueueEdit(
        {
          ...SCOPE,
          chatId: ROW.chatId,
          entryId: ROW.queuedMessageId,
          text: 'Edited',
          billing: editBilling,
        },
        ({ command }, own) => {
          expect(command).toEqual(EDIT[1]);
          return press(EDIT, own) as Promise<ChatCommandResult>;
        },
      );
      await press(EDIT, { ...device(), editBilling });
      await press(EDIT);
      expect(
        sent.map(({ mutation, remoteActor }) => [
          Reflect.get(Object(mutation) as object, 'billing') as unknown,
          remoteActor !== undefined,
        ]),
      ).toEqual([
        [editBilling, false],
        [undefined, true],
        [undefined, false],
      ]);
      expect(inMain).not.toHaveBeenCalled();
      const [stated] = sent;
      const billingOf = (revision?: number): unknown =>
        Reflect.get(
          withReadableEditBilling(stated, {
            manifest: {
              schemaRevisions: new Map(
                revision === undefined
                  ? []
                  : [['core.chat.turn.launch', revision]],
              ),
            },
          }).mutation,
          'billing',
        );
      expect([billingOf(10), billingOf(7), billingOf()]).toEqual([
        editBilling,
        undefined,
        undefined,
      ]);
    });

    it('sends nothing for an unpaired device, a check no device is behind, a held row or any other Portal queue command', async () => {
      const { sent, press, inMain } = queueOnDaemon();
      const portal = { origin: 'portal', caller: HOSTED } as const;
      paired = false;
      const revoked: readonly Parameters<Press>[] = [
        [CANCEL, device()],
        [FORCE, device()],
        [STEER, { canCommitSend: guard }, portal],
      ];
      for (const change of revoked)
        await expect(press(...change)).rejects.toBeInstanceOf(
          ChatSendAuthorizationRevokedError,
        );
      paired = true;
      const refused: readonly Parameters<Press>[] = [
        [CANCEL, { canCommitSend: () => true }],
        [FORCE, { ...device(), releaseHold: true }],
        [CANCEL, { canCommitSend: guard }, portal],
        [FORCE, { canCommitSend: guard }, portal],
        [STEER, undefined, portal],
        [
          STEER,
          { canCommitSend: guard },
          { ...portal, caller: { ...HOSTED, grants: ['core.chat.read'] } },
        ],
      ];
      for (const change of refused)
        await expect(press(...change)).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
      expect(sent).toEqual([]);
      expect(inMain).not.toHaveBeenCalled();
    });

    it("refuses another computer's change to a workflow assistant's queue, and sends this computer's own", async () => {
      const { sent, press, inMain } = queueOnDaemon();
      const worktreeId = 'wf-9ed70fe0-b2a0-4b6a-9e90-d5dd7271101a';
      const scope = { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId };
      const refused = {
        payload: {
          kind: 'permission_denied',
          details: { reason: 'workflow_chat_local' },
        },
      };
      for (const change of CHANGES)
        for (const task of [worktreeId, worktreeId.toUpperCase()])
          await expect(
            press(change, device(), { scope: { ...scope, worktreeId: task } }),
          ).rejects.toMatchObject(refused);
      await expect(
        press(
          STEER,
          { canCommitSend: guard },
          { origin: 'portal', caller: HOSTED, scope },
        ),
      ).rejects.toMatchObject(refused);
      expect(sent).toEqual([]);

      for (const change of CHANGES)
        await expect(
          press(change, undefined, { scope }),
        ).resolves.toMatchObject({ outcome: 'applied' });
      expect(sent).toHaveLength(CHANGES.length);
      for (const params of sent)
        expect(params).not.toHaveProperty('remoteActor');
      expect(inMain).not.toHaveBeenCalled();
    });

    it("ends a closed session's edit holds on core-daemon, after one still being saved", async () => {
      const { sent, answer, press } = queueOnDaemon();
      const saved = Promise.withResolvers<void>();
      answer(async ({ commandId }) => {
        await saved.promise;
        return { commandId, revision: 9, outcome: 'applied' };
      });
      const lock = press(LOCK, device('remote-session:2'));
      for (let turn = 0; sent.length === 0 && turn < 1_000; turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
      expect(sent).toHaveLength(1);
      paired = false;
      const released = releaseDaemonRemoteHolds('remote-session:2');
      await new Promise((resolve) => setImmediate(resolve));
      expect(sent).toHaveLength(1);
      saved.resolve();
      await Promise.all([lock, released]);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({
        mutation: { kind: 'lock', locked: false },
        remoteActor: { holdOwner: 'remote-session:2', sessionEnded: true },
      });
    });
  });
}
