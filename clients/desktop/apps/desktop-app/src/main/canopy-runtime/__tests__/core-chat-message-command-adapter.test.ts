import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';
import { CanopyClientError } from '@canopy/core-client';
import type { CanopyInstructionResult } from '@canopy/protocol/canopy-core';
import type {
  ChatCommand,
  ChatCommandEnvelope,
  ChatCommandExecutionOptions,
  ChatCommandResult,
  ChatStateCommandPort,
} from '@canopy/desktop-shared/types';
import * as agentHost from '@canopy/desktop-shared/node/agent-host-route/selector';
import { createDesktopRuntime } from '../desktop-runtime';
import {
  DAEMON_CHAT_QUEUE_PLATFORMS,
  type DaemonChatQueueWrites,
} from '../daemon-chat-queue-route';
import {
  DAEMON_CHAT_MESSAGING_PLATFORMS,
  type DaemonChatMessagingWrites,
} from '../daemon-chat-messaging-route';
import {
  CHAT_MESSAGE_COMMAND_ROUTES,
  withLegacyChatMessageCommand,
} from '../core-chat-message-command-adapter';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from '../core-chat-command-adapter';
import {
  dispatchTrustedChatQueueCancel,
  dispatchTrustedChatQueueForce,
  dispatchTrustedChatQueueUpdate,
} from '../core-chat-queue-dispatch';
import {
  enqueueResumeQueueOnDaemon,
  getResumeQueueFromDaemon,
  loadResumeQueueFromDaemon,
  saveResumeQueueToDaemon,
} from '../../services/resume-queue-storage';
import { ResumeQueueService } from '../../services/resume-queue-service';
import { usageLimitDaemon } from '../../__tests__/helpers/usage-limit-daemon';
import type { ResumeQueueSnapshot } from '@canopy/desktop-shared/types';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DAEMON_CHAT_LIVE_TURN_PLATFORMS,
  readDaemonChatQueueSnapshot,
  respondDaemonChatQuestion,
  resumeDaemonStoppedChatTurn,
  routeChatLiveTurnInstructions,
} from '../daemon-chat-live-turns-route';

const caller = {
  principalId: 'test-user',
  clientInstanceId: 'test-client',
  authorityId: 'local-desktop',
  interfaceKind: 'test' as const,
  grants: ['core.chat.write' as const],
};

function request(
  command: ChatCommand,
  expectedRevision?: number,
): ChatCommandEnvelope {
  return {
    schemaVersion: 1,
    commandId: 'command-1',
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    origin: 'portal',
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    command,
  };
}

function createPort(result: ChatCommandResult): {
  port: ChatStateCommandPort;
  command: jest.Mock<Promise<ChatCommandResult>>;
} {
  const command = jest.fn(() => Promise.resolve(result));
  const port: ChatStateCommandPort = {
    command,
    getState: jest.fn(),
    getTranscriptPage: jest.fn(),
    searchTranscript: jest.fn(),
    readVisual: jest.fn(),
    readToolOutput: jest.fn(),
    subscribe: jest.fn(() => () => {}),
  };
  return { port, command };
}

describe('chat message command adapter', () => {
  // The legacy port serves these commands in process, including Run now,
  // whose live-turn route reads the selector directly. The daemon cases
  // below inject their own routes for the operations under test.
  beforeEach(() => {
    jest.spyOn(agentHost, 'selectAgentHostRoute').mockReturnValue('in_process');
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const receipt: ChatCommandResult = {
    commandId: 'command-1',
    revision: 8,
    outcome: 'applied',
    messageId: 'message-1',
  };

  it.each<[string, ChatCommand]>([
    [
      'send',
      {
        type: 'chat.send_message',
        chatId: 'chat-1',
        userMessageId: 'message-1',
        text: 'Hello',
        attachmentPaths: ['/local/file'],
      },
    ],
    [
      'terminal prompt',
      {
        type: 'chat.commit_terminal_initial_prompt',
        chatId: 'chat-1',
        userMessageId: 'message-1',
        turnTimerMessageId: 'timer-1',
        text: 'Hello',
      },
    ],
    [
      'queue cancel',
      {
        type: 'chat.cancel_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'queue-1',
      },
    ],
    [
      'queue move',
      {
        type: 'chat.move_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'queue-2',
        beforeQueuedMessageId: 'queue-1',
      },
    ],
    [
      'queue move to tail',
      {
        type: 'chat.move_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'queue-1',
        beforeQueuedMessageId: null,
      },
    ],
    [
      'queue edit',
      {
        type: 'chat.edit_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'queue-1',
        text: 'Updated',
      },
    ],
    [
      'queue steer',
      {
        type: 'chat.steer_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'queue-1',
      },
    ],
    [
      'queue force',
      {
        type: 'chat.force_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'queue-1',
      },
    ],
  ])(
    'preserves the exact %s legacy command and receipt',
    async (_name, chatCommand) => {
      const { port, command } = createPort(receipt);
      const runtime = createDesktopRuntime({
        chatCommandPort: port,
      });
      const envelope = request(chatCommand, 7);
      const result = await dispatchTrustedChatCommand(
        envelope,
        createChatCommandDispatchOptions(port, runtime, caller),
      );
      expect(result).toEqual(receipt);
      expect(command).toHaveBeenCalledWith(envelope);
      await runtime.shutdown();
    },
  );

  it('carries plan review identity through the portable message contract', async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    const instruction = jest.spyOn(runtime, 'instruction');
    const approval = {
      requestId: 'review-1',
      planId: 'plan-1',
      revisionNumber: 2,
    };
    const send = {
      type: 'chat.send_message' as const,
      chatId: 'chat-1',
      userMessageId: 'message-1',
      text: 'Implement.',
      planReviewApproval: approval,
      trackedPlanImplementation: {
        planId: approval.planId,
        revisionNumber: approval.revisionNumber,
        userMessageId: 'message-1',
        startedAt: '2026-08-07T12:00:00.000Z',
      },
    };
    try {
      await dispatchTrustedChatCommand(
        request(send),
        createChatCommandDispatchOptions(port, runtime, caller),
      );
      expect(instruction).toHaveBeenCalledWith(
        'core.chat.message.send',
        expect.objectContaining({
          planReviewApproval: approval,
          trackedPlanImplementation: send.trackedPlanImplementation,
        }),
        expect.anything(),
      );
      expect(command).toHaveBeenCalledWith(request(send));
      command.mockClear();
      await runtime.instruction(
        'core.chat.message.send',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          commandId: 'portable-approval',
          chatId: 'chat-1',
          messageId: 'message-2',
          text: 'Implement.',
          planReviewApproval: approval,
          trackedPlanImplementation: {
            ...send.trackedPlanImplementation,
            userMessageId: 'message-2',
          },
          _meta: { idempotencyKey: 'portable-approval' },
        },
        { caller, metadata: { idempotencyKey: 'portable-approval' } },
      );
      expect(command.mock.calls).toHaveProperty(
        '0.0.command.planReviewApproval',
        approval,
      );
      expect(command.mock.calls).toHaveProperty(
        '0.0.command.trackedPlanImplementation.userMessageId',
        'message-2',
      );
      expect(command.mock.calls).toHaveProperty(
        '0.0.command.userMessageId',
        'message-2',
      );
    } finally {
      await runtime.shutdown();
    }
  });

  it('preserves steer intent in both directions across the portable send adapter', async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    const instruction = jest.spyOn(runtime, 'instruction');
    const send: ChatCommand = {
      type: 'chat.send_message',
      chatId: 'chat-1',
      userMessageId: 'message-1',
      text: 'Follow up.',
      sendWhileRunning: 'steer',
      steerTurnId: 'turn-1',
    };
    try {
      await dispatchTrustedChatCommand(
        request(send),
        createChatCommandDispatchOptions(port, runtime, caller),
      );
      expect(instruction).toHaveBeenCalledWith(
        'core.chat.message.send',
        expect.objectContaining({
          sendWhileRunning: 'steer',
          steerTurnId: 'turn-1',
        }),
        expect.anything(),
      );
      command.mockClear();
      await runtime.instruction(
        'core.chat.message.send',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          commandId: 'portable-steer',
          chatId: send.chatId,
          messageId: send.userMessageId,
          text: send.text,
          sendWhileRunning: send.sendWhileRunning,
          steerTurnId: send.steerTurnId,
          _meta: { idempotencyKey: 'portable-steer' },
        },
        { caller, metadata: { idempotencyKey: 'portable-steer' } },
      );
      expect(command).toHaveBeenCalledWith(
        expect.objectContaining({ command: send }),
      );

      // A send that asked for nothing carries no steer request either way.
      const plain: ChatCommand = {
        type: 'chat.send_message',
        chatId: 'chat-1',
        userMessageId: 'message-2',
        text: 'Queue this.',
      };
      instruction.mockClear();
      await dispatchTrustedChatCommand(
        { ...request(plain), commandId: 'command-2' },
        createChatCommandDispatchOptions(port, runtime, caller),
      );
      const sent = instruction.mock.calls
        .filter(([name]) => name === 'core.chat.message.send')
        .map(([, params]) => params);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ messageId: 'message-2' });
      expect(sent[0]).not.toHaveProperty('sendWhileRunning');
      expect(sent[0]).not.toHaveProperty('steerTurnId');
      command.mockClear();
      await runtime.instruction(
        'core.chat.message.send',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          commandId: 'portable-plain',
          chatId: plain.chatId,
          messageId: plain.userMessageId,
          text: plain.text,
          _meta: { idempotencyKey: 'portable-plain' },
        },
        { caller, metadata: { idempotencyKey: 'portable-plain' } },
      );
      // Equality skips only fields left undefined, so a steer field set on
      // the command fails this.
      expect(command).toHaveBeenCalledWith(
        expect.objectContaining({ command: plain }),
      );
    } finally {
      await runtime.shutdown();
    }
  });

  it.each(['Code', 'Cowork'])(
    '%s preserves trusted attachment identity and live authorization through canonical send and replay',
    async (mode) => {
      const { port, command } = createPort(receipt);
      const runtime = createDesktopRuntime({ chatCommandPort: port });
      const instruction = jest.spyOn(runtime, 'instruction');
      const envelope = {
        ...request({
          type: 'chat.send_message',
          chatId: 'chat-1',
          userMessageId: 'message-1',
          text: '',
          attachmentPaths: ['/local/original'],
        }),
        projectId: mode === 'Cowork' ? 'cowork-project' : 'project-1',
      };
      const executionOptions: ChatCommandExecutionOptions = {
        canCommitSend: jest.fn(() => true),
        portalSend: {
          chatId: 'chat-1',
          userMessageId: 'message-1',
          fingerprint: 'a'.repeat(64),
        },
      };
      const baseOptions = createChatCommandDispatchOptions(
        port,
        runtime,
        caller,
      );
      const options = {
        ...baseOptions,
        executionOptions,
        instruction: async (
          ...args: Parameters<typeof baseOptions.instruction>
        ): ReturnType<typeof baseOptions.instruction> => {
          await Promise.resolve();
          return baseOptions.instruction(...args);
        },
      };
      try {
        await expect(
          dispatchTrustedChatCommand(envelope, options),
        ).resolves.toEqual(receipt);
        expect(command).toHaveBeenNthCalledWith(1, envelope, executionOptions);
        command.mockResolvedValueOnce({
          ...receipt,
          outcome: 'already_applied',
        });
        const replay = { ...envelope, commandId: 'command-retry' };
        await expect(
          dispatchTrustedChatCommand(replay, options),
        ).resolves.toMatchObject({ outcome: 'already_applied' });
        expect(command).toHaveBeenNthCalledWith(2, replay, executionOptions);
        expect(instruction).toHaveBeenCalledWith(
          'core.chat.message.send',
          expect.objectContaining({ text: '', messageId: 'message-1' }),
          expect.objectContaining({ caller }),
        );
        await dispatchTrustedChatCommand(
          {
            ...request({
              type: 'chat.cancel_queued_message',
              chatId: 'chat-1',
              queuedMessageId: 'queue-1',
            }),
            commandId: 'command-2',
          },
          baseOptions,
        );
        expect(command.mock.calls[2]).toHaveLength(1);
      } finally {
        await runtime.shutdown();
      }
    },
  );

  it.each(['Code', 'Cowork'])(
    '%s cannot lose a pairing-revocation guard across canonical dispatch awaits',
    async (mode) => {
      const { port } = createPort(receipt);
      let authorized = true;
      const executionOptions: ChatCommandExecutionOptions = {
        canCommitSend: () => authorized,
        portalSend: {
          chatId: 'chat-1',
          userMessageId: 'message-1',
          fingerprint: 'b'.repeat(64),
        },
      };
      const guardedCommand = jest.fn(
        async (
          _request: ChatCommandEnvelope,
          options?: ChatCommandExecutionOptions,
        ): Promise<ChatCommandResult> => {
          await Promise.resolve();
          return options?.canCommitSend?.() === false
            ? { ...receipt, outcome: 'rejected', reason: 'Pairing revoked' }
            : receipt;
        },
      );
      port.command = guardedCommand;
      const runtime = createDesktopRuntime({ chatCommandPort: port });
      const baseOptions = createChatCommandDispatchOptions(
        port,
        runtime,
        caller,
      );
      const options = {
        ...baseOptions,
        executionOptions,
        instruction: async (
          ...args: Parameters<typeof baseOptions.instruction>
        ): ReturnType<typeof baseOptions.instruction> => {
          await Promise.resolve();
          authorized = false;
          return baseOptions.instruction(...args);
        },
      };
      const envelope = {
        ...request({
          type: 'chat.send_message',
          chatId: 'chat-1',
          userMessageId: 'message-1',
          text: '',
          attachmentPaths: ['/local/original'],
        }),
        projectId: mode === 'Cowork' ? 'cowork-project' : 'project-1',
      };
      try {
        await expect(
          dispatchTrustedChatCommand(envelope, options),
        ).resolves.toMatchObject({
          outcome: 'rejected',
          reason: 'Pairing revoked',
        });
        expect(guardedCommand).toHaveBeenCalledWith(envelope, executionOptions);
      } finally {
        await runtime.shutdown();
      }
    },
  );

  it('releases admission after invoking a long-running send', async () => {
    const { port, command } = createPort(receipt);
    let finishSend: (() => void) | undefined;
    command.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSend = (): void => resolve(receipt);
        }),
    );
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    const options = createChatCommandDispatchOptions(port, runtime, caller);
    const send = dispatchTrustedChatCommand(
      request({
        type: 'chat.send_message',
        chatId: 'chat-1',
        userMessageId: 'message-1',
        text: 'Hello',
      }),
      options,
    );
    try {
      await expect(
        dispatchTrustedChatCommand(
          {
            ...request({
              type: 'chat.cancel_queued_message',
              chatId: 'chat-1',
              queuedMessageId: 'queue-1',
            }),
            commandId: 'command-2',
          },
          options,
        ),
      ).resolves.toEqual(receipt);
      expect(command).toHaveBeenCalledTimes(2);
    } finally {
      finishSend?.();
      await send;
      await runtime.shutdown();
    }
  });

  it('refuses attachment references before any effect', async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    try {
      await expect(
        runtime.instruction(
          'core.chat.message.send',
          {
            scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
            commandId: 'attachments',
            chatId: 'chat-1',
            messageId: 'message-1',
            text: 'See the file.',
            attachments: [{ attachmentId: 'att-1' }],
            _meta: { idempotencyKey: 'attachments' },
          },
          { caller, metadata: { idempotencyKey: 'attachments' } },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      expect(command).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  it('refuses message settings and workspace files it cannot honor, naming them, before any effect', async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    try {
      await expect(
        runtime.instruction(
          'core.chat.message.send',
          {
            scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
            commandId: 'settings',
            chatId: 'chat-1',
            messageId: 'message-1',
            text: 'Use these settings.',
            model: 'claude-sonnet',
            modelConfig: { thinkingLevel: 'high', fastMode: true },
            fileReferences: [
              { kind: 'workspace-file', workspaceFileId: 'file-1' },
            ],
            _meta: { idempotencyKey: 'settings' },
          },
          { caller, metadata: { idempotencyKey: 'settings' } },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: { unsupported: ['model', 'modelConfig', 'fileReferences'] },
        },
      });
      expect(command).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  it("refuses a cloud send's revision 2 as unserved before any effect (CAN-6092)", async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    try {
      await expect(
        runtime.instruction(
          'core.chat.message.send',
          {
            scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
            commandId: 'revision-2',
            chatId: 'chat-1',
            messageId: 'message-1',
            text: 'Answer the accepted turn.',
            revision: 2,
            _meta: { idempotencyKey: 'revision-2' },
          },
          { caller, metadata: { idempotencyKey: 'revision-2' } },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: { unsupported: ['revision'], reason: 'unserved' },
        },
      });
      expect(command).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  it("refuses a cloud Send now's revision 2 options as unserved before any effect (CAN-6924)", async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    try {
      await expect(
        runtime.instruction(
          'core.chat.queue.entry.force',
          {
            scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
            commandId: 'force-2',
            chatId: 'chat-1',
            entryId: 'queue-1',
            interruptTurnId: 'turn-1',
            settings: 'kept',
            revision: 2,
            _meta: { idempotencyKey: 'force-2' },
          },
          { caller, metadata: { idempotencyKey: 'force-2' } },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: {
            unsupported: ['revision', 'interruptTurnId', 'settings'],
            reason: 'unserved',
          },
        },
      });
      expect(command).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  it("refuses a cloud hold's acquisitionId on an edit before any effect, and keeps its own lock (CAN-6106)", async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    const update = (
      key: string,
      mutation:
        | { kind: 'edit'; text: string; acquisitionId?: string }
        | { kind: 'lock'; locked: boolean; acquisitionId?: string },
    ): Promise<unknown> =>
      runtime.instruction(
        'core.chat.queue.entry.update',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          commandId: key,
          chatId: 'chat-1',
          entryId: 'queue-1',
          mutation,
          _meta: { idempotencyKey: key },
        },
        { caller, metadata: { idempotencyKey: key } },
      );
    try {
      await expect(
        update('held-edit', {
          kind: 'edit',
          text: 'Edited',
          acquisitionId: 'hold-1',
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: {
            reason: 'unserved',
            unsupported: ['mutation.acquisitionId'],
          },
        },
      });
      expect(command).not.toHaveBeenCalled();
      await update('lock', {
        kind: 'lock',
        locked: true,
        acquisitionId: 'acquisition-1',
      });
      expect(command).toHaveBeenCalledWith({
        schemaVersion: 1,
        commandId: 'lock',
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        command: {
          type: 'chat.set_queued_message_edit_lock',
          chatId: 'chat-1',
          queuedMessageId: 'queue-1',
          locked: true,
          acquisitionId: 'acquisition-1',
        },
      });
    } finally {
      await runtime.shutdown();
    }
  });

  it("keeps a window edit's attachments in process as replace or clear, and refuses a core caller's host attachments (CAN-9199 S29a)", async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({
      chatCommandPort: port,
      chatQueueRoute: { route: () => 'in_process', platform: () => 'linux' },
    });
    const options = createChatCommandDispatchOptions(port, runtime, caller);
    const local = (
      commandId: string,
      edit: Partial<Extract<ChatCommand, { type: 'chat.edit_queued_message' }>>,
    ): ChatCommandEnvelope => ({
      schemaVersion: 1,
      commandId,
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      command: {
        type: 'chat.edit_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'queue-1',
        text: 'edited',
        ...edit,
      },
    });
    try {
      // replace: the port gets exactly the window's attachments.
      const replace = local('edit-replace', {
        attachmentPaths: ['/tmp/new.png'],
        fileReferences: [{ displayPath: 'a.ts', absolutePath: '/repo/a.ts' }],
      });
      await dispatchTrustedChatCommand(replace, options);
      expect(command).toHaveBeenLastCalledWith(replace);
      // clear: none, which the port's local edit commits as no attachments.
      const clear = local('edit-clear', {});
      await dispatchTrustedChatCommand(clear, options);
      expect(command).toHaveBeenLastCalledWith(clear);
      expect(command).toHaveBeenCalledTimes(2);
      for (const attachments of [
        { mode: 'replace' as const, attachmentPaths: ['/tmp/new.png'] },
        { mode: 'clear' as const },
      ]) {
        const key = `core-${attachments.mode}`;
        await expect(
          runtime.instruction(
            'core.chat.queue.entry.update',
            {
              scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
              commandId: key,
              chatId: 'chat-1',
              entryId: 'queue-1',
              mutation: { kind: 'edit', text: 'edited', attachments },
              _meta: { idempotencyKey: key },
            },
            { caller, metadata: { idempotencyKey: key } },
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            details: {
              reason: 'unserved',
              unsupported: ['mutation.attachments'],
            },
          },
        });
      }
      expect(command).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.shutdown();
    }
  });

  it('preserves an absent revision and a replayed receipt', async () => {
    const replay = { ...receipt, outcome: 'already_applied' as const };
    const { port, command } = createPort(replay);
    const runtime = createDesktopRuntime({
      chatCommandPort: port,
    });
    const envelope = request({
      type: 'chat.cancel_queued_message',
      chatId: 'chat-1',
      queuedMessageId: 'queue-1',
    });
    expect(
      await dispatchTrustedChatCommand(
        envelope,
        createChatCommandDispatchOptions(port, runtime, caller),
      ),
    ).toEqual(replay);
    expect(command).toHaveBeenCalledWith(envelope);
    await runtime.shutdown();
  });

  it('reconstructs a portable queue command without a legacy capture', async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({
      chatCommandPort: port,
    });
    expect(
      await runtime.instruction(
        'core.chat.queue.entry.update',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          commandId: 'command-1',
          _meta: { idempotencyKey: 'command-1' },
          chatId: 'chat-1',
          entryId: 'queue-1',
          mutation: { kind: 'steer' },
        },
        { caller, metadata: { idempotencyKey: 'command-1' } },
      ),
    ).toEqual(receipt);
    expect(command).toHaveBeenCalledWith({
      schemaVersion: 1,
      commandId: 'command-1',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      command: {
        type: 'chat.steer_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'queue-1',
      },
    });
    await runtime.shutdown();
  });

  it.each(['queue-1', null] as const)(
    'reconstructs a portable queue move before %s without a legacy capture',
    async (beforeEntryId) => {
      const { port, command } = createPort(receipt);
      const runtime = createDesktopRuntime({ chatCommandPort: port });
      try {
        expect(
          await runtime.instruction(
            'core.chat.queue.entry.update',
            {
              scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
              commandId: 'command-1',
              _meta: { idempotencyKey: 'command-1' },
              chatId: 'chat-1',
              entryId: 'queue-2',
              expectedRevision: 7,
              mutation: { kind: 'move', beforeEntryId },
            },
            { caller, metadata: { idempotencyKey: 'command-1' } },
          ),
        ).toEqual(receipt);
        expect(command).toHaveBeenCalledWith({
          schemaVersion: 1,
          commandId: 'command-1',
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          expectedRevision: 7,
          command: {
            type: 'chat.move_queued_message',
            chatId: 'chat-1',
            queuedMessageId: 'queue-2',
            beforeQueuedMessageId: beforeEntryId,
          },
        });
      } finally {
        await runtime.shutdown();
      }
    },
  );

  it.each(['wire', 'dispatcher'] as const)(
    'rejects a %s key that differs from the durable command id',
    async (source) => {
      const { port, command } = createPort(receipt);
      const runtime = createDesktopRuntime({
        chatCommandPort: port,
      });
      try {
        await expect(
          runtime.instruction(
            'core.chat.queue.entry.cancel',
            {
              scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
              commandId: 'command-1',
              _meta: {
                idempotencyKey: source === 'wire' ? 'another-key' : 'command-1',
              },
              chatId: 'chat-1',
              entryId: 'queue-1',
            },
            {
              caller,
              metadata: {
                idempotencyKey:
                  source === 'dispatcher' ? 'another-key' : 'command-1',
              },
            },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        expect(command).not.toHaveBeenCalled();
      } finally {
        await runtime.shutdown();
      }
    },
  );

  it('carries entry revisions between core params and chat commands', async () => {
    const { port, command } = createPort(receipt);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    try {
      await runtime.instruction(
        'core.chat.queue.entry.force',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          commandId: 'command-1',
          _meta: { idempotencyKey: 'command-1' },
          chatId: 'chat-1',
          entryId: 'queue-1',
          entryRevision: 4,
        },
        { caller, metadata: { idempotencyKey: 'command-1' } },
      );
      expect(command).toHaveBeenCalledWith(
        expect.objectContaining({
          command: {
            type: 'chat.force_queued_message',
            chatId: 'chat-1',
            queuedMessageId: 'queue-1',
            queuedMessageRevision: 4,
          },
        }),
      );
    } finally {
      await runtime.shutdown();
    }
    const cancel: ChatCommand = {
      type: 'chat.cancel_queued_message',
      chatId: 'chat-1',
      queuedMessageId: 'queue-1',
      queuedMessageRevision: 2,
    };
    expect(
      CHAT_MESSAGE_COMMAND_ROUTES['chat.cancel_queued_message']?.toParams(
        cancel,
        request(cancel),
      ),
    ).toMatchObject({ entryId: 'queue-1', entryRevision: 2 });
  });

  describe('daemon chat queue route (CAN-9199 S29a)', () => {
    it('enables darwin, linux, and win32 platforms', () => {
      expect(DAEMON_CHAT_QUEUE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes queue cancel and update to core-daemon under daemon route without in-process fallback', async () => {
      const { port, command } = createPort(receipt);
      const daemonReceipt: CanopyInstructionResult<'core.chat.queue.entry.cancel'> =
        {
          commandId: 'daemon-cmd-1',
          revision: 12,
          outcome: 'applied',
          entityId: 'chat-1',
        };
      const daemonCancel = jest.fn<
        ReturnType<DaemonChatQueueWrites['cancel']>,
        Parameters<DaemonChatQueueWrites['cancel']>
      >((_params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        return Promise.resolve(daemonReceipt);
      });
      const daemonUpdate = jest.fn<
        ReturnType<DaemonChatQueueWrites['update']>,
        Parameters<DaemonChatQueueWrites['update']>
      >((params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        if (params.mutation.kind === 'steer') {
          return Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message: 'Queued message steering requires live turn execution.',
              details: { reason: 'execution_uncomposed', mutation: 'steer' },
              retry: { kind: 'never' },
            }),
          );
        }
        return Promise.resolve({
          ...daemonReceipt,
          commandId: params.commandId,
        });
      });
      const daemon: DaemonChatQueueWrites = {
        cancel: daemonCancel,
        update: daemonUpdate,
      };
      const runtime = createDesktopRuntime({
        chatCommandPort: port,
        chatQueueRoute: {
          route: () => 'daemon',
          platform: () => 'win32',
          daemon,
        },
      });
      try {
        await expect(
          runtime.instruction(
            'core.chat.queue.entry.cancel',
            {
              scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
              commandId: 'daemon-cmd-1',
              chatId: 'chat-1',
              entryId: 'queue-1',
              entryRevision: 2,
              _meta: { idempotencyKey: 'daemon-cmd-1' },
            },
            { caller, metadata: { idempotencyKey: 'daemon-cmd-1' } },
          ),
        ).resolves.toEqual(daemonReceipt);

        for (const [commandId, mutation] of [
          ['daemon-edit', { kind: 'edit' as const, text: 'edited' }],
          ['daemon-move', { kind: 'move' as const, beforeEntryId: null }],
          [
            'daemon-lock',
            { kind: 'lock' as const, locked: true, acquisitionId: 'acq-1' },
          ],
        ] as const) {
          await expect(
            runtime.instruction(
              'core.chat.queue.entry.update',
              {
                scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
                commandId,
                chatId: 'chat-1',
                entryId: 'queue-1',
                mutation,
                _meta: { idempotencyKey: commandId },
              },
              { caller, metadata: { idempotencyKey: commandId } },
            ),
          ).resolves.toMatchObject({ commandId, outcome: 'applied' });
        }

        // Steer refusal stays typed with zero in-process fallback.
        await expect(
          runtime.instruction(
            'core.chat.queue.entry.update',
            {
              scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
              commandId: 'daemon-steer',
              chatId: 'chat-1',
              entryId: 'queue-1',
              mutation: { kind: 'steer' },
              _meta: { idempotencyKey: 'daemon-steer' },
            },
            { caller, metadata: { idempotencyKey: 'daemon-steer' } },
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            details: { reason: 'execution_uncomposed', mutation: 'steer' },
          },
        });

        expect(daemonCancel).toHaveBeenCalledTimes(1);
        expect(daemonUpdate).toHaveBeenCalledTimes(4);
        expect(command).not.toHaveBeenCalled();

        // Force and send both stay in process in S29a.
        await runtime.instruction(
          'core.chat.queue.entry.force',
          {
            scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
            commandId: 'inproc-force',
            chatId: 'chat-1',
            entryId: 'queue-1',
            _meta: { idempotencyKey: 'inproc-force' },
          },
          { caller, metadata: { idempotencyKey: 'inproc-force' } },
        );
        await runtime.instruction(
          'core.chat.message.send',
          {
            scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
            commandId: 'inproc-send',
            chatId: 'chat-1',
            messageId: 'message-inproc-1',
            text: 'Stay in process under daemon queue route.',
            _meta: { idempotencyKey: 'inproc-send' },
          },
          { caller, metadata: { idempotencyKey: 'inproc-send' } },
        );
        expect(command).toHaveBeenCalledTimes(2);
        expect(command).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            commandId: 'inproc-force',
            command: {
              type: 'chat.force_queued_message',
              chatId: 'chat-1',
              queuedMessageId: 'queue-1',
            },
          }),
        );
        expect(command.mock.calls).toHaveProperty(
          '1.0.commandId',
          'inproc-send',
        );
        expect(command.mock.calls).toHaveProperty(
          '1.0.command.type',
          'chat.send_message',
        );
        expect(command.mock.calls).toHaveProperty(
          '1.0.command.userMessageId',
          'message-inproc-1',
        );
        expect(daemonCancel).toHaveBeenCalledTimes(1);
        expect(daemonUpdate).toHaveBeenCalledTimes(4);
      } finally {
        await runtime.shutdown();
      }
    });

    describe('remote-controller authorization on the daemon route', () => {
      const daemonReceipt: CanopyInstructionResult<'core.chat.queue.entry.cancel'> =
        {
          commandId: 'command-1',
          revision: 12,
          outcome: 'applied',
          entityId: 'chat-1',
        };
      function routedRuntime(): {
        runtime: ReturnType<typeof createDesktopRuntime>;
        port: ChatStateCommandPort;
        command: jest.Mock<Promise<ChatCommandResult>>;
        daemonCancel: jest.Mock<
          ReturnType<DaemonChatQueueWrites['cancel']>,
          Parameters<DaemonChatQueueWrites['cancel']>
        >;
        daemonUpdate: jest.Mock<
          ReturnType<DaemonChatQueueWrites['update']>,
          Parameters<DaemonChatQueueWrites['update']>
        >;
      } {
        const { port, command } = createPort(receipt);
        const daemonCancel = jest.fn<
          ReturnType<DaemonChatQueueWrites['cancel']>,
          Parameters<DaemonChatQueueWrites['cancel']>
        >((params, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          return Promise.resolve({
            ...daemonReceipt,
            commandId: params.commandId,
          });
        });
        const daemonUpdate = jest.fn<
          ReturnType<DaemonChatQueueWrites['update']>,
          Parameters<DaemonChatQueueWrites['update']>
        >((params, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          return Promise.resolve({
            ...daemonReceipt,
            commandId: params.commandId,
          });
        });
        const runtime = createDesktopRuntime({
          chatCommandPort: port,
          chatQueueRoute: {
            route: () => 'daemon',
            platform: () => 'linux',
            daemon: { cancel: daemonCancel, update: daemonUpdate },
          },
        });
        return { runtime, port, command, daemonCancel, daemonUpdate };
      }
      function localRequest(command: ChatCommand): ChatCommandEnvelope {
        const { origin: _origin, ...local } = request(command);
        void _origin;
        return local;
      }

      it('refuses an unpaired remote controller before routing, as the in-process port does', async () => {
        const { runtime, port, command, daemonCancel, daemonUpdate } =
          routedRuntime();
        const canCommitSend = jest.fn(() => false);
        const executionOptions: ChatCommandExecutionOptions = {
          canCommitSend,
          remoteController: true,
          remoteInput: true,
        };
        const options = {
          ...createChatCommandDispatchOptions(port, runtime, caller),
          executionOptions,
        };
        try {
          await expect(
            dispatchTrustedChatCommand(
              localRequest({
                type: 'chat.cancel_queued_message',
                chatId: 'chat-1',
                queuedMessageId: 'queue-1',
              }),
              options,
            ),
          ).rejects.toThrow(
            'The paired session no longer authorizes this send.',
          );
          await expect(
            dispatchTrustedChatCommand(
              {
                ...localRequest({
                  type: 'chat.move_queued_message',
                  chatId: 'chat-1',
                  queuedMessageId: 'queue-1',
                  beforeQueuedMessageId: null,
                }),
                commandId: 'command-2',
              },
              options,
            ),
          ).rejects.toThrow(
            'The paired session no longer authorizes this send.',
          );
          expect(canCommitSend).toHaveBeenCalled();
          expect(daemonCancel).not.toHaveBeenCalled();
          expect(daemonUpdate).not.toHaveBeenCalled();
          expect(command).not.toHaveBeenCalled();
        } finally {
          await runtime.shutdown();
        }
      });

      it('refuses a paired remote controller edit whose hold and input restrictions the daemon cannot enforce', async () => {
        const { runtime, port, command, daemonCancel, daemonUpdate } =
          routedRuntime();
        const options = {
          ...createChatCommandDispatchOptions(port, runtime, caller),
          executionOptions: {
            canCommitSend: (): boolean => true,
            remoteInput: true,
            remoteHoldOwner: 'remote-session-1',
          } satisfies ChatCommandExecutionOptions,
        };
        try {
          await expect(
            dispatchTrustedChatCommand(
              localRequest({
                type: 'chat.edit_queued_message',
                chatId: 'chat-1',
                queuedMessageId: 'queue-1',
                text: 'remote edit',
              }),
              options,
            ),
          ).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              details: {
                reason: 'remote_authorization_unbound',
                operation: 'core.chat.queue.entry.update',
                unsupported: [
                  'canCommitSend',
                  'remoteInput',
                  'remoteHoldOwner',
                ],
              },
              retry: { kind: 'never' },
            },
          });
          await expect(
            dispatchTrustedChatCommand(
              {
                ...localRequest({
                  type: 'chat.set_queued_message_edit_lock',
                  chatId: 'chat-1',
                  queuedMessageId: 'queue-1',
                  locked: true,
                }),
                commandId: 'command-lock',
              },
              options,
            ),
          ).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              details: { reason: 'remote_authorization_unbound' },
            },
          });
          // A Portal-origin cancel carries no trusted daemon binding either.
          await expect(
            dispatchTrustedChatCommand(
              {
                ...request({
                  type: 'chat.cancel_queued_message',
                  chatId: 'chat-1',
                  queuedMessageId: 'queue-1',
                }),
                commandId: 'command-portal',
              },
              createChatCommandDispatchOptions(port, runtime, caller),
            ),
          ).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              details: {
                reason: 'remote_authorization_unbound',
                operation: 'core.chat.queue.entry.cancel',
                unsupported: ['origin'],
              },
            },
          });
          expect(daemonCancel).not.toHaveBeenCalled();
          expect(daemonUpdate).not.toHaveBeenCalled();
          expect(command).not.toHaveBeenCalled();

          // This computer's own window carries no remote facts and routes.
          await expect(
            dispatchTrustedChatCommand(
              {
                ...localRequest({
                  type: 'chat.edit_queued_message',
                  chatId: 'chat-1',
                  queuedMessageId: 'queue-1',
                  text: 'local edit',
                }),
                commandId: 'command-local',
              },
              createChatCommandDispatchOptions(port, runtime, caller),
            ),
          ).resolves.toMatchObject({
            commandId: 'command-local',
            outcome: 'applied',
          });
          expect(daemonUpdate).toHaveBeenCalledTimes(1);
          expect(command).not.toHaveBeenCalled();
        } finally {
          await runtime.shutdown();
        }
      });

      it("carries a window edit's captured attachments to the daemon as replace, or clear when it has none", async () => {
        const { runtime, port, command, daemonUpdate } = routedRuntime();
        const options = createChatCommandDispatchOptions(port, runtime, caller);
        const fileReferences = [
          {
            displayPath: 'src/app.ts',
            absolutePath: '/repo/src/app.ts',
            repoName: 'repo',
            textStart: 4,
          },
        ];
        try {
          await expect(
            dispatchTrustedChatCommand(
              {
                ...localRequest({
                  type: 'chat.edit_queued_message',
                  chatId: 'chat-1',
                  queuedMessageId: 'queue-1',
                  text: 'with files',
                  fileReferences,
                  attachmentPaths: ['/tmp/shot.png'],
                  attachmentPromptContexts: [
                    {
                      attachmentPath: '/tmp/shot.png',
                      promptKind: 'in-app-browser-resource',
                    },
                  ],
                  queuedMessageRevision: 2,
                }),
                commandId: 'command-replace',
              },
              options,
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          expect(daemonUpdate.mock.calls[0]?.[0]).toEqual({
            scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
            commandId: 'command-replace',
            chatId: 'chat-1',
            entryId: 'queue-1',
            entryRevision: 2,
            mutation: {
              kind: 'edit',
              text: 'with files',
              attachments: {
                mode: 'replace',
                fileReferences,
                attachmentPaths: ['/tmp/shot.png'],
                attachmentPromptContexts: [
                  {
                    attachmentPath: '/tmp/shot.png',
                    promptKind: 'in-app-browser-resource',
                  },
                ],
              },
            },
            _meta: { idempotencyKey: 'command-replace' },
          });

          // The window removed every attachment: the daemon clears them.
          await expect(
            dispatchTrustedChatCommand(
              {
                ...localRequest({
                  type: 'chat.edit_queued_message',
                  chatId: 'chat-1',
                  queuedMessageId: 'queue-1',
                  text: 'no files',
                }),
                commandId: 'command-clear',
              },
              options,
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          expect(daemonUpdate.mock.calls[1]?.[0].mutation).toEqual({
            kind: 'edit',
            text: 'no files',
            attachments: { mode: 'clear' },
          });

          // A move carries no attachments.
          await dispatchTrustedChatCommand(
            {
              ...localRequest({
                type: 'chat.move_queued_message',
                chatId: 'chat-1',
                queuedMessageId: 'queue-1',
                beforeQueuedMessageId: null,
              }),
              commandId: 'command-move',
            },
            options,
          );
          expect(daemonUpdate.mock.calls[2]?.[0].mutation).toEqual({
            kind: 'move',
            beforeEntryId: null,
          });

          // A core caller's edit has no captured command: text only, so the
          // daemon keeps the entry's attachments.
          await runtime.instruction(
            'core.chat.queue.entry.update',
            {
              scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
              commandId: 'command-core',
              chatId: 'chat-1',
              entryId: 'queue-1',
              mutation: { kind: 'edit', text: 'core text' },
              _meta: { idempotencyKey: 'command-core' },
            },
            { caller, metadata: { idempotencyKey: 'command-core' } },
          );
          expect(daemonUpdate.mock.calls[3]?.[0].mutation).toEqual({
            kind: 'edit',
            text: 'core text',
          });

          // Its own host paths are refused before routing, never forwarded.
          for (const attachments of [
            { mode: 'replace' as const, attachmentPaths: ['/etc/passwd'] },
            { mode: 'clear' as const },
          ]) {
            await expect(
              runtime.instruction(
                'core.chat.queue.entry.update',
                {
                  scope: {
                    workspaceId: 'project-1',
                    worktreeId: 'worktree-1',
                  },
                  commandId: `command-core-${attachments.mode}`,
                  chatId: 'chat-1',
                  entryId: 'queue-1',
                  mutation: { kind: 'edit', text: 'core text', attachments },
                  _meta: {
                    idempotencyKey: `command-core-${attachments.mode}`,
                  },
                },
                {
                  caller,
                  metadata: {
                    idempotencyKey: `command-core-${attachments.mode}`,
                  },
                },
              ),
            ).rejects.toMatchObject({
              payload: {
                kind: 'capability_unavailable',
                details: {
                  reason: 'unserved',
                  unsupported: ['mutation.attachments'],
                },
              },
            });
          }
          expect(daemonUpdate).toHaveBeenCalledTimes(4);
          expect(command).not.toHaveBeenCalled();
        } finally {
          await runtime.shutdown();
        }
      });
    });

    it('throws typed without falling back when daemon is unreachable or reply is lost after dispatch', async () => {
      const { port, command } = createPort(receipt);
      const daemon: DaemonChatQueueWrites = {
        cancel: jest.fn(() =>
          Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'Daemon socket unreachable.',
              retry: { kind: 'never' },
            }),
          ),
        ),
        update: jest.fn((_params, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          return Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'Connection dropped after send.',
              retry: { kind: 'same_idempotency_key', delayMs: 250 },
            }),
          );
        }),
      };
      const runtime = createDesktopRuntime({
        chatCommandPort: port,
        chatQueueRoute: {
          route: () => 'daemon',
          platform: () => 'darwin',
          daemon,
        },
      });
      try {
        await expect(
          runtime.instruction(
            'core.chat.queue.entry.cancel',
            {
              scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
              commandId: 'unreachable-cancel',
              chatId: 'chat-1',
              entryId: 'queue-1',
              _meta: { idempotencyKey: 'unreachable-cancel' },
            },
            { caller, metadata: { idempotencyKey: 'unreachable-cancel' } },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });

        await expect(
          runtime.instruction(
            'core.chat.queue.entry.update',
            {
              scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
              commandId: 'unknown-edit',
              chatId: 'chat-1',
              entryId: 'queue-1',
              mutation: { kind: 'edit', text: 'edited' },
              _meta: { idempotencyKey: 'unknown-edit' },
            },
            { caller, metadata: { idempotencyKey: 'unknown-edit' } },
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            message: 'The outcome is unknown.',
            retry: { kind: 'never' },
          },
        });

        expect(command).not.toHaveBeenCalled();
      } finally {
        await runtime.shutdown();
      }
    });
  });

  describe('daemon chat live-turn routes (CAN-9199 B2-A)', () => {
    const scope = { workspaceId: 'project-1', worktreeId: 'worktree-1' };
    const context = (key?: string): never =>
      ({
        caller,
        metadata: key === undefined ? {} : { idempotencyKey: key },
        signal: new AbortController().signal,
      }) as never;
    const session = (): {
      instruction: jest.Mock;
      query: jest.Mock;
      open: () => Promise<never>;
    } => {
      const instruction = jest.fn((name: string) =>
        Promise.resolve(
          name === 'core.chat.turn.resume'
            ? { disposition: 'stale' }
            : { commandId: 'c', revision: 1, outcome: 'applied' },
        ),
      );
      const query = jest.fn(() =>
        Promise.resolve({
          snapshots: [
            {
              projectId: 'project-1',
              worktreeId: 'worktree-1',
              chatId: 'chat-1',
              queue: [{ id: 'q-1', text: 'Hi', enqueuedAtMs: 1 }],
            },
          ],
        }),
      );
      return {
        instruction,
        query,
        open: () => Promise.resolve({ instruction, query } as never),
      };
    };
    const passThrough = <T>(
      _scope: unknown,
      run: () => Promise<T>,
    ): Promise<T> => run();

    it('enables darwin, linux, and win32 platforms', () => {
      expect(DAEMON_CHAT_LIVE_TURN_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('keeps force, input delivery and question answers in process under in_process, and routes them under daemon with no fallback', async () => {
      const inProcess = {
        'core.chat.queue.entry.force': jest.fn(() => Promise.resolve('local')),
        'core.chat.inputDelivery.action': jest.fn(() =>
          Promise.resolve('local'),
        ),
        'core.chat.question.respond': jest.fn(() => Promise.resolve('local')),
      };
      const daemon = session();
      const force = {
        scope,
        commandId: 'force-1',
        chatId: 'chat-1',
        entryId: 'q-1',
        _meta: { idempotencyKey: 'force-1' },
      };
      const local = routeChatLiveTurnInstructions(
        inProcess as never,
        passThrough,
        {
          route: () => 'in_process',
          platform: () => 'win32',
          session: daemon.open,
        },
      );
      await expect(
        local['core.chat.queue.entry.force']?.(
          force as never,
          context('force-1'),
        ),
      ).resolves.toBe('local');
      expect(daemon.instruction).not.toHaveBeenCalled();

      const routed = routeChatLiveTurnInstructions(
        inProcess as never,
        passThrough,
        {
          route: () => 'daemon',
          platform: () => 'win32',
          session: daemon.open,
        },
      );
      await routed['core.chat.queue.entry.force']?.(force, context('force-1'));
      await routed['core.chat.question.respond']?.(
        { chatId: 'chat-1', questionId: 'qq', dismissed: true },
        context(),
      );
      await routed['core.chat.inputDelivery.action']?.(
        {
          scope,
          commandId: 'row-1',
          chatId: 'chat-1',
          rowId: 'r',
          rowRevision: 1,
          action: 'dismiss',
          _meta: { idempotencyKey: 'row-1' },
        },
        context('row-1'),
      );
      expect(
        daemon.instruction.mock.calls.map(([name]): unknown => name as unknown),
      ).toEqual([
        'core.chat.queue.entry.force',
        'core.chat.question.respond',
        'core.chat.inputDelivery.action',
      ]);
      expect(inProcess['core.chat.queue.entry.force']).toHaveBeenCalledTimes(1);
      expect(inProcess['core.chat.question.respond']).not.toHaveBeenCalled();
      await expect(
        routed['core.chat.queue.entry.force']?.(
          force as never,
          context('other'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });

      // A daemon refusal stays typed; nothing falls back.
      daemon.instruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'uncomposed',
          details: { reason: 'execution_uncomposed' },
          retry: { kind: 'never' },
        }),
      );
      await expect(
        routed['core.chat.queue.entry.force']?.(
          force as never,
          context('force-1'),
        ),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'execution_uncomposed' } },
      });
      expect(inProcess['core.chat.queue.entry.force']).toHaveBeenCalledTimes(1);
    });

    it('refuses a held-row release and a remote controller Run now typed on the daemon route (CAN-7947)', async () => {
      const daemon = session();
      const routed = routeChatLiveTurnInstructions(
        { 'core.chat.queue.entry.force': jest.fn() },
        passThrough,
        {
          route: () => 'daemon',
          platform: () => 'darwin',
          session: daemon.open,
        },
      );
      for (const executionOptions of [
        { releaseHold: true as const },
        { canCommitSend: (): boolean => true, remoteInput: true as const },
      ])
        await expect(
          withLegacyChatMessageCommand(
            {
              ...request({
                type: 'chat.force_queued_message',
                chatId: 'chat-1',
                queuedMessageId: 'q-1',
              } as never),
              commandId: 'force-held',
              origin: 'desktop',
            },
            () =>
              routed['core.chat.queue.entry.force']?.(
                {
                  scope,
                  commandId: 'force-held',
                  chatId: 'chat-1',
                  entryId: 'q-1',
                  _meta: { idempotencyKey: 'force-held' },
                },
                context('force-held'),
              ) as Promise<unknown>,
            jest.fn(),
            executionOptions as never,
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            details: { reason: 'remote_authorization_unbound' },
          },
        });
      expect(daemon.instruction).not.toHaveBeenCalled();
    });

    it('reads queue snapshots and resumes from the daemon only under the daemon route', async () => {
      const daemon = session();
      const target = {
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        userMessageId: 'm-1',
      };
      expect(
        await readDaemonChatQueueSnapshot(target, {
          route: () => 'in_process',
          platform: () => 'linux',
          session: daemon.open,
        }),
      ).toBeNull();
      expect(
        await resumeDaemonStoppedChatTurn(target, {
          route: () => 'in_process',
          platform: () => 'linux',
          session: daemon.open,
        }),
      ).toBeNull();
      const options = {
        route: (): 'daemon' => 'daemon',
        platform: (): 'win32' => 'win32',
        session: daemon.open,
      };
      expect(await readDaemonChatQueueSnapshot(target, options)).toEqual([
        {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          queue: [{ id: 'q-1', text: 'Hi', enqueuedAtMs: 1 }],
        },
      ]);
      expect(daemon.query).toHaveBeenCalledWith(
        'core.chat.queue.snapshot.get',
        {
          scope,
        },
      );
      expect(await resumeDaemonStoppedChatTurn(target, options)).toEqual({
        disposition: 'stale',
      });
      expect(daemon.instruction).toHaveBeenCalledWith('core.chat.turn.resume', {
        scope,
        chatId: 'chat-1',
        userMessageId: 'm-1',
      });
    });

    it("finds a renderer answer's question in the daemon snapshot, and refuses an unknown or stale request id typed for answer and dismiss (Ruling 17:58 Q1)", async () => {
      const daemon = session();
      daemon.query.mockImplementation(() =>
        Promise.resolve({
          pendingQuestions: [
            {
              requestId: 'req-1',
              chatId: 'chat-1',
              questions: [
                { id: 'pick', question: 'Which?' },
                { question: 'Why?' },
              ],
            },
          ],
        }),
      );
      const options = {
        route: (): 'daemon' => 'daemon',
        platform: (): 'darwin' => 'darwin',
        session: daemon.open,
      };
      // The asking window's declared chats name the scopes to read.
      const chats = [
        { projectId: 'project-1', worktreeId: 'worktree-1', chatId: 'chat-1' },
        { projectId: 'project-1', worktreeId: 'worktree-1', chatId: 'chat-2' },
      ];
      expect(
        await respondDaemonChatQuestion(
          { requestId: 'req-1', chats },
          { ...options, route: () => 'in_process' },
        ),
      ).toBeNull();
      expect(daemon.query).not.toHaveBeenCalled();

      for (const answers of [
        [{ questionId: 'pick', question: 'Which?', selectedOptions: ['A'] }],
        undefined,
      ]) {
        await expect(
          respondDaemonChatQuestion(
            { requestId: 'req-unknown', answers, chats },
            options,
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'not_found', code: 'core.chat.question.notFound' },
        });
        // A window that declared no chats has no scope to read: refused too.
        await expect(
          respondDaemonChatQuestion(
            { requestId: 'req-1', answers, chats: [] },
            options,
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'not_found', code: 'core.chat.question.notFound' },
        });
        // A remote controller's answer carries facts no daemon binding holds.
        await expect(
          respondDaemonChatQuestion(
            { requestId: 'req-1', answers, chats, remote: true },
            options,
          ),
        ).rejects.toMatchObject({
          payload: { details: { reason: 'remote_authorization_unbound' } },
        });
      }
      expect(daemon.instruction).not.toHaveBeenCalled();
      // One snapshot read per distinct scope, task-wide.
      expect(daemon.query.mock.calls).toEqual([
        ['core.chat.snapshot.get', { scope }],
        ['core.chat.snapshot.get', { scope }],
      ]);

      await expect(
        respondDaemonChatQuestion(
          {
            requestId: 'req-1',
            answers: [
              {
                questionId: 'pick',
                question: 'Which?',
                selectedOptions: ['A'],
              },
              {
                question: 'Why?',
                selectedOptions: [],
                freeformText: 'Because',
              },
            ],
            chats,
          },
          options,
        ),
      ).resolves.toBe(true);
      await respondDaemonChatQuestion({ requestId: 'req-1', chats }, options);
      expect(daemon.instruction.mock.calls).toEqual([
        [
          'core.chat.question.respond',
          {
            chatId: 'chat-1',
            questionId: 'req-1',
            answers: {
              pick: { selectedOptions: ['A'] },
              1: { selectedOptions: [], freeformText: 'Because' },
            },
          },
        ],
        [
          'core.chat.question.respond',
          { chatId: 'chat-1', questionId: 'req-1', dismissed: true },
        ],
      ]);

      // The daemon's own refusal (a secret request, D7) stays typed.
      daemon.instruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'invalid_argument',
          code: 'core.chat.question.invalidState',
          message: 'settled',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        respondDaemonChatQuestion({ requestId: 'req-1', chats }, options),
      ).rejects.toMatchObject({
        payload: { code: 'core.chat.question.invalidState' },
      });
    });

    it('keeps searching past an unrelated refused scope for answer and dismiss, and keeps the refusal when no scope holds the question (Run 2 I1)', async () => {
      const daemon = session();
      const assistant = {
        workspaceId: 'project-1',
        worktreeId: 'workflow-assistant-1',
      };
      const refusal = (): CanopyClientError =>
        new CanopyClientError({
          kind: 'permission_denied',
          message: 'Workflow assistant chats are not read here.',
          retry: { kind: 'never' },
        });
      daemon.query.mockImplementation(
        (_name: string, params: { scope: { worktreeId: string } }) =>
          params.scope.worktreeId === assistant.worktreeId
            ? Promise.reject(refusal())
            : Promise.resolve({
                pendingQuestions: [
                  {
                    requestId: 'req-1',
                    chatId: 'chat-1',
                    questions: [{ id: 'pick', question: 'Which?' }],
                  },
                ],
              }),
      );
      const options = {
        route: (): 'daemon' => 'daemon',
        platform: (): 'darwin' => 'darwin',
        session: daemon.open,
      };
      // A pulled-out panel can declare a Workflow Assistant before a worktree chat.
      const chats = [
        {
          projectId: assistant.workspaceId,
          worktreeId: assistant.worktreeId,
        },
        { projectId: 'project-1', worktreeId: 'worktree-1' },
      ];
      await expect(
        respondDaemonChatQuestion(
          {
            requestId: 'req-1',
            answers: [
              {
                questionId: 'pick',
                question: 'Which?',
                selectedOptions: ['A'],
              },
            ],
            chats,
          },
          options,
        ),
      ).resolves.toBe(true);
      await expect(
        respondDaemonChatQuestion({ requestId: 'req-1', chats }, options),
      ).resolves.toBe(true);
      expect(daemon.instruction.mock.calls).toEqual([
        [
          'core.chat.question.respond',
          {
            chatId: 'chat-1',
            questionId: 'req-1',
            answers: { pick: { selectedOptions: ['A'] } },
          },
        ],
        [
          'core.chat.question.respond',
          { chatId: 'chat-1', questionId: 'req-1', dismissed: true },
        ],
      ]);

      // Not found anywhere: the scope refusal stays the typed answer.
      await expect(
        respondDaemonChatQuestion({ requestId: 'req-unknown', chats }, options),
      ).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });

      // A transport failure is not a scope refusal: it still stops the search.
      daemon.query.mockReset();
      daemon.query.mockRejectedValueOnce(new Error('socket closed'));
      await expect(
        respondDaemonChatQuestion(
          { requestId: 'req-1', chats: chats.slice(1).concat(chats[0]) },
          options,
        ),
      ).rejects.toThrow('socket closed');
      expect(daemon.query).toHaveBeenCalledTimes(1);
      expect(daemon.instruction).toHaveBeenCalledTimes(2);
    });
  });

  describe('daemon chat messaging route (CAN-9199 S31a)', () => {
    const scope = { workspaceId: 'project-1', worktreeId: 'worktree-1' };
    const terminalParams = (
      commandId: string,
    ): CanopyInstructionParams<'core.chat.message.send'> => ({
      scope,
      commandId,
      chatId: 'chat-1',
      messageId: `message-${commandId}`,
      text: 'Hello',
      origin: {
        kind: 'terminalInitialPrompt' as const,
        turnTimerMessageId: `timer-${commandId}`,
      },
      _meta: { idempotencyKey: commandId },
    });

    it('enables darwin, linux, and win32 platforms', () => {
      expect(DAEMON_CHAT_MESSAGING_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes plain terminal prompt commits and plain standard sends to core-daemon; host-state sends and commits refuse typed and never write in process (S31a, B2-A S31b, Ruling 17:58 Q3)', async () => {
      const { port, command } = createPort(receipt);
      const daemonSend = jest.fn<
        ReturnType<DaemonChatMessagingWrites['send']>,
        Parameters<DaemonChatMessagingWrites['send']>
      >((params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        return Promise.resolve({
          commandId: params.commandId,
          revision: 4,
          outcome: 'applied',
          entityId: 'chat-1',
          messageId: params.messageId,
        });
      });
      const runtime = createDesktopRuntime({
        chatCommandPort: port,
        chatMessagingRoute: {
          route: () => 'daemon',
          platform: () => 'win32',
          daemon: { send: daemonSend },
        },
      });
      try {
        await expect(
          runtime.instruction(
            'core.chat.message.send',
            terminalParams('term-1'),
            { caller, metadata: { idempotencyKey: 'term-1' } },
          ),
        ).resolves.toMatchObject({ commandId: 'term-1', outcome: 'applied' });
        expect(daemonSend).toHaveBeenCalledTimes(1);
        expect(daemonSend.mock.calls[0]?.[3]).toMatchObject({
          idempotencyKey: 'term-1',
        });
        expect(command).not.toHaveBeenCalled();

        // B2-A (S31b): a plain standard send goes to the daemon too.
        const plainSend = {
          scope,
          commandId: 'command-1',
          chatId: 'chat-1',
          messageId: 'message-1',
          text: 'Hello',
          _meta: { idempotencyKey: 'command-1' },
        };
        await runtime.instruction('core.chat.message.send', plainSend, {
          caller,
          metadata: { idempotencyKey: 'command-1' },
        });
        expect(daemonSend).toHaveBeenCalledTimes(2);
        expect(command).not.toHaveBeenCalled();

        // After the flip, a legacy send carrying a model the wire cannot
        // carry refuses typed; it never writes in main (Ruling 17:58 Q3).
        const hostStateRefusal = {
          payload: {
            kind: 'capability_unavailable',
            details: { reason: 'host_state_unwired' },
          },
        };
        await expect(
          withLegacyChatMessageCommand(
            {
              ...request({
                type: 'chat.send_message',
                chatId: 'chat-1',
                userMessageId: 'message-model',
                text: 'Hello',
                model: 'sonnet',
              } as never),
              commandId: 'command-model',
              origin: 'desktop',
            },
            () =>
              runtime.instruction(
                'core.chat.message.send',
                {
                  ...plainSend,
                  commandId: 'command-model',
                  messageId: 'message-model',
                  _meta: { idempotencyKey: 'command-model' },
                },
                { caller, metadata: { idempotencyKey: 'command-model' } },
              ),
            jest.fn(),
          ),
        ).rejects.toMatchObject(hostStateRefusal);
        expect(command).not.toHaveBeenCalled();

        // So does a legacy commit carrying attachments the wire cannot carry.
        const legacy = request({
          type: 'chat.commit_terminal_initial_prompt',
          chatId: 'chat-1',
          userMessageId: 'message-host',
          turnTimerMessageId: 'timer-host',
          text: 'Hello',
          attachmentPaths: ['/host/only/a.png'],
        });
        const release = jest.fn();
        await expect(
          withLegacyChatMessageCommand(
            { ...legacy, commandId: 'host-1' },
            () =>
              runtime.instruction(
                'core.chat.message.send',
                {
                  ...terminalParams('host-1'),
                  messageId: 'message-host',
                  origin: {
                    kind: 'terminalInitialPrompt',
                    turnTimerMessageId: 'timer-host',
                  },
                },
                { caller, metadata: { idempotencyKey: 'host-1' } },
              ),
            release,
          ),
        ).rejects.toMatchObject(hostStateRefusal);
        expect(command).not.toHaveBeenCalled();
        expect(daemonSend).toHaveBeenCalledTimes(2);
      } finally {
        await runtime.shutdown();
      }
    });

    it('keeps every send in process under the in_process route', async () => {
      const { port, command } = createPort(receipt);
      const daemonSend = jest.fn();
      const runtime = createDesktopRuntime({
        chatCommandPort: port,
        chatMessagingRoute: {
          route: () => 'in_process',
          platform: () => 'linux',
          daemon: { send: daemonSend },
        },
      });
      try {
        await runtime.instruction(
          'core.chat.message.send',
          { ...terminalParams('command-1'), messageId: 'message-1' },
          { caller, metadata: { idempotencyKey: 'command-1' } },
        );
        expect(command).toHaveBeenCalledTimes(1);
        expect(daemonSend).not.toHaveBeenCalled();
      } finally {
        await runtime.shutdown();
      }
    });

    it('throws typed without falling back when the daemon is unreachable or the reply is lost after dispatch', async () => {
      const { port, command } = createPort(receipt);
      let calls = 0;
      const daemon: DaemonChatMessagingWrites = {
        send: jest.fn((_params, attempt) => {
          calls += 1;
          if (calls === 1)
            return Promise.reject(
              new CanopyClientError({
                kind: 'unavailable',
                message: 'Daemon socket unreachable.',
                retry: { kind: 'never' },
              }),
            );
          attempt.markReached();
          attempt.markDispatched();
          return Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'Connection dropped after send.',
              retry: { kind: 'same_idempotency_key', delayMs: 250 },
            }),
          );
        }),
      };
      const runtime = createDesktopRuntime({
        chatCommandPort: port,
        chatMessagingRoute: {
          route: () => 'daemon',
          platform: () => 'darwin',
          daemon,
        },
      });
      try {
        await expect(
          runtime.instruction(
            'core.chat.message.send',
            terminalParams('unreachable-1'),
            { caller, metadata: { idempotencyKey: 'unreachable-1' } },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        await expect(
          runtime.instruction(
            'core.chat.message.send',
            terminalParams('unknown-1'),
            { caller, metadata: { idempotencyKey: 'unknown-1' } },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', message: 'The outcome is unknown.' },
        });
        expect(command).not.toHaveBeenCalled();
      } finally {
        await runtime.shutdown();
      }
    });

    it('routes a plain desktop terminal prompt commit to core-daemon and refuses the same commit from Portal typed, never in process (Ruling 17:58 Q3)', async () => {
      const { port, command } = createPort(receipt);
      const daemonSend = jest.fn<
        ReturnType<DaemonChatMessagingWrites['send']>,
        Parameters<DaemonChatMessagingWrites['send']>
      >((params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        return Promise.resolve({
          commandId: params.commandId,
          revision: 4,
          outcome: 'applied',
          entityId: 'chat-1',
          messageId: params.messageId,
        });
      });
      const runtime = createDesktopRuntime({
        chatCommandPort: port,
        chatMessagingRoute: {
          route: () => 'daemon',
          platform: () => 'darwin',
          daemon: { send: daemonSend },
        },
      });
      const commit = (
        commandId: string,
        origin: 'desktop' | 'portal',
      ): Promise<unknown> =>
        withLegacyChatMessageCommand(
          {
            ...request({
              type: 'chat.commit_terminal_initial_prompt',
              chatId: 'chat-1',
              userMessageId: `message-${commandId}`,
              turnTimerMessageId: `timer-${commandId}`,
              text: 'Hello',
            }),
            commandId,
            origin,
          },
          () =>
            runtime.instruction(
              'core.chat.message.send',
              terminalParams(commandId),
              { caller, metadata: { idempotencyKey: commandId } },
            ),
          jest.fn(),
        );
      try {
        await commit('desktop-1', 'desktop');
        expect(daemonSend).toHaveBeenCalledTimes(1);
        expect(command).not.toHaveBeenCalled();
        // Portal's origin checks run only in main's in-process port, which
        // no longer writes after the flip: the commit refuses typed.
        await expect(commit('portal-1', 'portal')).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            details: { reason: 'host_state_unwired' },
          },
        });
        expect(daemonSend).toHaveBeenCalledTimes(1);
        expect(command).not.toHaveBeenCalled();
      } finally {
        await runtime.shutdown();
      }
    });
  });

  describe('CAN-9908 dedicated chat queue IPC dispatchers', () => {
    it('routes edit, lock, cancel and force directly to their canonical daemon queue instructions', async () => {
      const daemonCancel = jest.fn(
        (
          params: CanopyInstructionParams<'core.chat.queue.entry.cancel'>,
        ): Promise<CanopyInstructionResult<'core.chat.queue.entry.cancel'>> =>
          Promise.resolve({
            commandId: params.commandId,
            revision: 5,
            outcome: 'applied',
          }),
      );
      const daemonUpdate = jest.fn(
        (
          params: CanopyInstructionParams<'core.chat.queue.entry.update'>,
        ): Promise<CanopyInstructionResult<'core.chat.queue.entry.update'>> =>
          Promise.resolve({
            commandId: params.commandId,
            revision: 6,
            outcome: 'applied',
          }),
      );
      const daemonForce = jest.fn(
        (
          _op: string,
          params: CanopyInstructionParams<'core.chat.queue.entry.force'>,
        ): Promise<CanopyInstructionResult<'core.chat.queue.entry.force'>> =>
          Promise.resolve({
            commandId: params.commandId,
            revision: 7,
            outcome: 'applied',
          }),
      );
      const { port, command } = createPort({
        commandId: 'unused',
        revision: 1,
        outcome: 'applied',
      });
      const runtime = createDesktopRuntime({
        chatCommandPort: port,
        chatQueueRoute: {
          route: () => 'daemon',
          platform: () => 'darwin',
          daemon: { cancel: daemonCancel, update: daemonUpdate },
        },
      });
      try {
        const editRes = await dispatchTrustedChatQueueUpdate(
          {
            schemaVersion: 1,
            commandId: 'q-edit-1',
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            command: {
              type: 'chat.edit_queued_message',
              chatId: 'chat-1',
              queuedMessageId: 'entry-1',
              text: 'updated text',
              attachmentPaths: ['/tmp/example.png'],
            },
          },
          { port, dispatcher: runtime, caller },
        );
        expect(editRes).toMatchObject({
          commandId: 'q-edit-1',
          revision: 6,
          outcome: 'applied',
        });
        expect(daemonUpdate).toHaveBeenCalledTimes(1);
        expect(daemonUpdate.mock.calls[0]?.[0]).toMatchObject({
          chatId: 'chat-1',
          entryId: 'entry-1',
          mutation: {
            kind: 'edit',
            text: 'updated text',
            attachments: {
              mode: 'replace',
              attachmentPaths: ['/tmp/example.png'],
            },
          },
        });

        const lockRes = await dispatchTrustedChatQueueUpdate(
          {
            schemaVersion: 1,
            commandId: 'q-lock-1',
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            command: {
              type: 'chat.set_queued_message_edit_lock',
              chatId: 'chat-1',
              queuedMessageId: 'entry-1',
              locked: true,
            },
          },
          { port, dispatcher: runtime, caller },
        );
        expect(lockRes).toMatchObject({
          commandId: 'q-lock-1',
          revision: 6,
          outcome: 'applied',
        });
        expect(daemonUpdate).toHaveBeenCalledTimes(2);
        expect(daemonUpdate.mock.calls[1]?.[0]).toMatchObject({
          mutation: { kind: 'lock', locked: true },
        });

        const cancelRes = await dispatchTrustedChatQueueCancel(
          {
            schemaVersion: 1,
            commandId: 'q-cancel-1',
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            command: {
              type: 'chat.cancel_queued_message',
              chatId: 'chat-1',
              queuedMessageId: 'entry-1',
            },
          },
          { port, dispatcher: runtime, caller },
        );
        expect(cancelRes).toMatchObject({
          commandId: 'q-cancel-1',
          revision: 5,
          outcome: 'applied',
        });
        expect(daemonCancel).toHaveBeenCalledTimes(1);

        const routedLiveTurns = routeChatLiveTurnInstructions(
          { 'core.chat.queue.entry.force': jest.fn() },
          async (_scope, run) => run(),
          {
            route: () => 'daemon',
            platform: () => 'win32',
            session: () =>
              Promise.resolve({
                instruction: daemonForce as never,
                query: jest.fn() as never,
              }),
          },
        );
        const forceDispatcher = {
          isShuttingDown: (): boolean => false,
          daemonChatStatePort: undefined,
          instruction: (
            name: string,
            params: unknown,
            options: {
              caller: typeof caller;
              metadata: { idempotencyKey: string };
            },
          ): Promise<unknown> => {
            expect(name).toBe('core.chat.queue.entry.force');
            const forceHandler = routedLiveTurns['core.chat.queue.entry.force'];
            if (!forceHandler) {
              throw new Error('Expected core.chat.queue.entry.force handler');
            }
            return Promise.resolve(
              forceHandler(
                params as CanopyInstructionParams<'core.chat.queue.entry.force'>,
                {
                  caller: options.caller,
                  metadata: options.metadata,
                  signal: new AbortController().signal,
                } as never,
              ),
            );
          },
        };
        const forceRes = await dispatchTrustedChatQueueForce(
          {
            schemaVersion: 1,
            commandId: 'q-force-1',
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            command: {
              type: 'chat.force_queued_message',
              chatId: 'chat-1',
              queuedMessageId: 'entry-1',
            },
          },
          { port, dispatcher: forceDispatcher as never, caller },
        );
        expect(forceRes).toMatchObject({
          commandId: 'q-force-1',
          revision: 7,
          outcome: 'applied',
        });
        expect(daemonForce).toHaveBeenCalledWith(
          'core.chat.queue.entry.force',
          expect.objectContaining({
            commandId: 'q-force-1',
            chatId: 'chat-1',
            entryId: 'entry-1',
          }),
          expect.anything(),
        );
        expect(command).not.toHaveBeenCalled();

        // Rejects wrong command type before touching the dispatcher.
        await expect(
          dispatchTrustedChatQueueCancel(
            {
              schemaVersion: 1,
              commandId: 'q-bad-1',
              projectId: 'project-1',
              worktreeId: 'worktree-1',
              command: {
                type: 'chat.force_queued_message',
                chatId: 'chat-1',
                queuedMessageId: 'entry-1',
              },
            },
            { port, dispatcher: runtime, caller },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'invalid_argument' },
        });
      } finally {
        await runtime.shutdown();
      }
    });
  });

  describe('CAN-9908 resume-queue:get and resume-queue:enqueue daemon route', () => {
    it('routes snapshot reads and enqueues through core-daemon and recovers from an outage', async () => {
      const root = await mkdtemp(join(tmpdir(), 'can9908-desktop-rq-'));
      const previousDataDir = process.env.CANOPY_DATA_DIR;
      const previousReachable = usageLimitDaemon.reachable;
      process.env.CANOPY_DATA_DIR = root;
      usageLimitDaemon.reset();
      try {
        const changed: ResumeQueueSnapshot[] = [];
        const service = new ResumeQueueService({
          load: loadResumeQueueFromDaemon,
          save: saveResumeQueueToDaemon,
          getSnapshot: getResumeQueueFromDaemon,
          enqueue: enqueueResumeQueueOnDaemon,
          now: (): number => 1_700_000_000_000,
          changed: (snap): void => {
            changed.push(snap);
          },
          dispatch: (): Promise<'resumed'> => Promise.resolve('resumed'),
          reconcile: (): Promise<{ status: 'waiting' }> =>
            Promise.resolve({ status: 'waiting' }),
        });

        const empty = await service.readSnapshot();
        expect(empty).toEqual({
          version: 1,
          revision: 0,
          paused: false,
          entries: [],
        });

        const item = {
          target: {
            kind: 'chat' as const,
            projectId: 'app-advisor',
            worktreeId: 'home',
            chatId: 'resume-chat-1',
          },
          interruptionId: '1001',
          title: 'Interrupted Chat',
          workspaceName: 'Workspace',
          providers: ['claude' as const],
        };

        const afterEnqueue = await service.enqueue([item]);
        expect(afterEnqueue.revision).toBe(1);
        expect(afterEnqueue.entries).toHaveLength(1);
        expect(afterEnqueue.entries[0]).toMatchObject({
          target: item.target,
          interruptionId: '1001',
          status: 'waiting',
        });

        const fetched = await service.readSnapshot();
        expect(fetched).toEqual(afterEnqueue);

        // A daemon outage during readSnapshot keeps the cached snapshot,
        // unpaused, and the same service recovers once the daemon is back.
        usageLimitDaemon.reachable = false;
        const duringOutage = await service.readSnapshot();
        expect(duringOutage).toEqual(afterEnqueue);
        expect(duringOutage.paused).toBe(false);
        expect(duringOutage.error).toBeUndefined();

        // An enqueue during the outage rejects typed, without pausing.
        const second = {
          ...item,
          target: { ...item.target, chatId: 'resume-chat-2' },
          interruptionId: '1002',
        };
        await expect(service.enqueue([second])).rejects.toMatchObject({
          payload: { code: 'core.agent.usageLimit.unavailable' },
        });
        expect(service.snapshot().paused).toBe(false);
        expect(service.snapshot().error).toBeUndefined();

        usageLimitDaemon.reachable = true;
        expect(await service.readSnapshot()).toEqual(afterEnqueue);
        const afterRecovery = await service.enqueue([second]);
        expect(afterRecovery.paused).toBe(false);
        expect(
          afterRecovery.entries.map((entry) => entry.interruptionId),
        ).toEqual(['1001', '1002']);
        expect(changed.some((snap) => snap.paused)).toBe(false);

        // A cold start during an outage does not latch initialize(): the next
        // call on the same instance loads the intact daemon queue.
        usageLimitDaemon.reachable = false;
        const coldChanged: ResumeQueueSnapshot[] = [];
        const cold = new ResumeQueueService({
          load: loadResumeQueueFromDaemon,
          save: saveResumeQueueToDaemon,
          getSnapshot: getResumeQueueFromDaemon,
          enqueue: enqueueResumeQueueOnDaemon,
          now: (): number => 1_700_000_000_001,
          changed: (snap): void => {
            coldChanged.push(snap);
          },
          dispatch: (): Promise<'resumed'> => Promise.resolve('resumed'),
          reconcile: (): Promise<{ status: 'waiting' }> =>
            Promise.resolve({ status: 'waiting' }),
        });
        await expect(cold.initialize()).rejects.toMatchObject({
          payload: { code: 'core.agent.usageLimit.unavailable' },
        });
        expect(cold.snapshot().paused).toBe(false);
        await expect(cold.enqueue([item])).rejects.toMatchObject({
          payload: { code: 'core.agent.usageLimit.unavailable' },
        });
        expect(cold.snapshot().paused).toBe(false);
        usageLimitDaemon.reachable = true;
        await cold.initialize();
        expect(cold.snapshot()).toEqual(afterRecovery);
        expect(await cold.readSnapshot()).toEqual(afterRecovery);
        expect(coldChanged.some((snap) => snap.paused)).toBe(false);

        // Corrupt daemon state still pauses (fails closed, nothing discarded).
        await writeFile(join(root, 'resume-queue.json'), '{not json');
        const corrupt = await cold.readSnapshot();
        expect(corrupt.paused).toBe(true);
        expect(corrupt.error).toContain('could not be saved or loaded');
        expect(corrupt.entries).toHaveLength(2);
      } finally {
        usageLimitDaemon.reachable = previousReachable;
        usageLimitDaemon.reset();
        if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = previousDataDir;
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
