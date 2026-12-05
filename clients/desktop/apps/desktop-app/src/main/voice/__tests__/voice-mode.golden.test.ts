import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ChatCommandRequest,
  PersistedChatMessage,
  VoiceEventPayload,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  VoiceAgentUnavailableError,
  VoiceChatUnavailableError,
} from '@canopy/core-runtime/voice';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import type { VoiceMediaEvent } from '@canopy/desktop-shared/voice-call/media-channels';
import type {
  ForkedSpeechWorker,
  SpeechEngines,
  SpeechWorker,
} from '../../voice-call/speech-host';
import type { MoonshineDictation } from '../moonshine-dictation';
import type { VoiceCall } from '../../voice-call/call';
import type { VoiceMediaWindow } from '../../voice-call/media-window';
import type {
  ConversationEvent,
  ConversationPorts,
  VoiceAgentTurn,
  VoiceConversation,
} from '../../voice-call/conversation';
import type { VoiceHandoffStatus } from '@canopy/protocol/remote-control';
import type { CoreVoiceConversationHost } from '@canopy/core-runtime/voice';
import type {
  SpeechWorkerCommand,
  SpeechWorkerEvent,
} from '../../voice-call/speech-protocol';
import type { AsrModelFiles } from '../../voice-call/config';
import { getChatQueueService } from '../../services/chat-queue-service';
import type { ChatScopeKey } from '../../services/chat-state-contracts';
import * as chatStateServiceModule from '../../services/chat-state-service';
import { ChatStateService } from '../../services/chat-state-service';
import { ChatStateV2Repository } from '../../services/chat-state-v2-repository';

/*
 * Voice mode's desktop host (CAN-8468). Voice turns are main-owned chat
 * commits: a `system` message with a `voice_turn` block that is still in
 * the chat after a restart, saved once per turn, and refused for a chat
 * that isn't open and writable. A handoff is a normal `chat.send_message`
 * through the chat command path the composer uses (so the chat's
 * approvals, model and audit apply), marked as voice input, with the
 * handoff id as the message id. The voice agent's model is the person's
 * voice agent model through helper routing, and one that can't run says
 * where to fix it.
 */

const mockState = {
  dispatched: [] as {
    request: ChatCommandRequest;
    caller: unknown;
    executionOptions?: Record<string, unknown>;
  }[],
  /** Remote-control bridges by webContents ID (CAN-8781). */
  bridges: new Map<number, { device: string; authorized: boolean }>(),
  outcome: 'applied' as 'applied' | 'rejected',
  committed: [] as unknown[],
  workspaceType: 'multi-repo' as string,
  replyModel: { model: 'claude-haiku' } as { model: string } | null,
  replyChoices: [] as unknown[],
  replyScopes: [] as unknown[],
  modelError: null as Error | null,
  preferences: { voiceHandoffAsksFirst: true } as Record<string, unknown>,
  /** Reads of a handed-off turn's state or reply (CAN-8781). */
  handoffReads: 0,
};

jest.mock('../../canopy-runtime/desktop-runtime', (): unknown => ({
  getActiveDesktopRuntime: (): unknown => ({
    isShuttingDown: (): boolean => false,
  }),
}));
jest.mock('../../canopy-runtime/desktop-runtime-identity', (): unknown => ({
  LOCAL_DESKTOP_AUTHORITY_ID: 'local-authority',
}));
jest.mock('../../canopy-runtime/core-chat-command-adapter', (): unknown => ({
  createChatCommandDispatchOptions: (
    _port: unknown,
    _runtime: unknown,
    caller: CanopyCallerDescriptor,
  ): unknown => ({ caller }),
  dispatchTrustedChatCommand: (
    request: ChatCommandRequest,
    options: { caller: unknown; executionOptions?: Record<string, unknown> },
  ): Promise<unknown> => {
    mockState.dispatched.push({
      request,
      caller: options.caller,
      ...(options.executionOptions
        ? { executionOptions: options.executionOptions }
        : {}),
    });
    return Promise.resolve({
      commandId: request.commandId,
      revision: 1,
      outcome: mockState.outcome,
      ...(mockState.outcome === 'rejected' ? { reason: 'Not now.' } : {}),
    });
  },
}));
jest.mock('../../remote-control/host/bridge-window', (): unknown => ({
  resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
    mockState.bridges.get(sender.id)?.device ?? null,
  remoteBridgeCommitGuard: (sender: {
    id: number;
  }): (() => boolean) | undefined =>
    mockState.bridges.has(sender.id)
      ? (): boolean => mockState.bridges.get(sender.id)?.authorized === true
      : undefined,
  remoteBridgeHoldOwner: (sender: { id: number }): string | undefined =>
    mockState.bridges.has(sender.id) ? `hold-${String(sender.id)}` : undefined,
}));
jest.mock('../../remote-control/host/remote-sender-label', (): unknown => ({
  remoteBridgeSenderLabel: (sender: { id: number }): string | undefined =>
    mockState.bridges.has(sender.id) ? 'Pixel' : undefined,
}));
jest.mock('../../ipc/chat-state', (): unknown => ({
  getChatStateCommandPort: (): unknown => ({}),
}));
jest.mock('../../lib/preferences-store', (): unknown => ({
  readPreferencesFile: (): Promise<unknown> =>
    Promise.resolve(mockState.preferences),
}));
jest.mock('../../lib/workspace-persistence', (): unknown => ({
  readWorkspaceConfig: (): Promise<unknown> =>
    Promise.resolve({ type: mockState.workspaceType }),
}));
jest.mock('../../remote-control/host/hosted-chat-desktop', (): unknown => ({
  createOrchestratorChatReads: (): unknown => ({
    getState: (): Promise<unknown> =>
      Promise.resolve({
        tabsFile: { tabs: [{ id: 'chat-1', kind: 'chat' }] },
      }),
    transcriptPage: (): Promise<unknown> =>
      Promise.resolve({
        messages: [
          {
            id: 'm1',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: 'Fix the flaky test.' }],
          },
          {
            id: 'voice-1',
            role: 'system',
            timestamp: 2,
            blocks: [
              {
                type: 'voice_turn',
                speaker: 'agent',
                text: "I've handed that to the chat's agent.",
                timestamp: 2,
                sessionId: 'session-1',
              },
            ],
          },
        ],
        totalMessages: 2,
        transcriptRevision: 1,
      }),
  }),
}));
jest.mock(
  '../../remote-control/host/hosted-orchestrator-desktop',
  (): unknown => ({
    readChatTurnStatus: (): Promise<string> => {
      mockState.handoffReads += 1;
      return Promise.resolve('running');
    },
  }),
);
jest.mock('../../voice-call/handoff-reply', (): unknown => ({
  readHandoffReply: (): Promise<string> => {
    mockState.handoffReads += 1;
    return Promise.resolve('Done.');
  },
}));
jest.mock('../../voice-call/provider-language-model', (): unknown => ({
  resolveReplyModel: (): Promise<unknown> =>
    Promise.resolve(mockState.replyModel),
  runReplyModel: (
    choice: unknown,
    request: { scope?: unknown },
  ): Promise<unknown> => {
    mockState.replyChoices.push(choice);
    mockState.replyScopes.push(request.scope);
    return mockState.modelError
      ? Promise.reject(mockState.modelError)
      : Promise.resolve({ say: 'Hi.' });
  },
}));
jest.mock('../voice-features', (): unknown => ({
  voiceFeaturesEnabled: (): boolean => true,
}));

const SCOPE: ChatScopeKey = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
};
const TARGET = { ...SCOPE, chatId: 'chat-1' };

function serviceOver(dir: string): {
  service: ChatStateService;
  repository: ChatStateV2Repository;
} {
  const repository = new ChatStateV2Repository({
    resolvePaths: (
      scope,
    ): { tabs: string; archives: string; journal: string } => {
      const prefix = join(dir, `${scope.projectId}--${scope.worktreeId}`);
      return {
        tabs: `${prefix}-chats.json`,
        archives: `${prefix}-archives.json`,
        journal: `${prefix}-journal.jsonl`,
      };
    },
  });
  let ids = 0;
  const service = new ChatStateService({
    repository,
    now: (): number => 1_786_104_000_000,
    createId: (): string => `event-${(ids += 1)}`,
    dispatch: (): Promise<void> => Promise.resolve(),
    onInputPickup: (): Promise<void> => Promise.resolve(),
    authorizeSend: (): Promise<void> => Promise.resolve(),
    approvePlanReview: (): Promise<boolean> => Promise.resolve(true),
    withPlanReviewRevision: async <T>(
      _request: unknown,
      commit: () => Promise<T>,
    ): Promise<{ accepted: true; result: T }> => ({
      accepted: true,
      result: await commit(),
    }),
    cleanupSession: (): Promise<void> => Promise.resolve(),
    recordDiagnostic: (): void => undefined,
  });
  return { service, repository };
}

describe('voice turns in the chat (CAN-8468)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'canopy-voice-mode-'));
  });
  afterEach(() => {
    getChatQueueService().resetForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves both sides of a voice turn once, as system rows still in the chat after a restart', async () => {
    const first = serviceOver(dir);
    const created = await first.service.command({
      schemaVersion: 1,
      commandId: 'create-chat',
      ...SCOPE,
      command: {
        type: 'chat.create_tab',
        tabId: 'chat-1',
        title: 'Voice chat',
        providerType: 'claude',
        model: 'claude-opus-4-6',
      },
    });
    expect(created.outcome).toBe('applied');

    const user = {
      turnId: 'utterance-0000000001',
      sessionId: 'session-aaaaaaaaaaaaaaaa',
      speaker: 'user' as const,
      text: 'Add dark mode to settings.',
    };
    await expect(first.service.commitVoiceTurn(TARGET, user)).resolves.toBe(
      true,
    );
    // Saving the same turn again changes nothing.
    await expect(first.service.commitVoiceTurn(TARGET, user)).resolves.toBe(
      true,
    );
    // A later row (as the handed-off message is), then the reply that
    // belongs right after the person's turn: it is placed there.
    await first.service.commitVoiceTurn(TARGET, {
      turnId: 'utterance-0000000003',
      sessionId: user.sessionId,
      speaker: 'user',
      text: 'Thanks.',
    });
    await first.service.commitVoiceTurn(TARGET, {
      turnId: 'reply-0000000000001',
      sessionId: user.sessionId,
      speaker: 'agent',
      text: "On it. I've handed that to the chat's agent.",
      handoffId: 'handoff-00000000001',
      afterTurnId: user.turnId,
    });
    await first.repository.drainAll();

    // A restart: a new store over the same files.
    const restarted = serviceOver(dir);
    const state = await restarted.repository.getState(SCOPE, {
      chatIds: ['chat-1'],
      fullTranscript: true,
    });
    const tab = state.tabsFile.tabs.find(
      (candidate) => candidate.id === 'chat-1',
    );
    const voice = (tab?.messages ?? []).filter((message) =>
      message.blocks.some((block) => block.type === 'voice_turn'),
    );
    expect(voice).toEqual([
      expect.objectContaining({
        id: 'voice-utterance-0000000001',
        role: 'system',
        blocks: [
          expect.objectContaining({
            type: 'voice_turn',
            speaker: 'user',
            text: 'Add dark mode to settings.',
            sessionId: 'session-aaaaaaaaaaaaaaaa',
          }),
        ],
      }),
      expect.objectContaining({
        id: 'voice-reply-0000000000001',
        role: 'system',
        blocks: [
          expect.objectContaining({
            type: 'voice_turn',
            speaker: 'agent',
            handoffId: 'handoff-00000000001',
          }),
        ],
      }),
      expect.objectContaining({ id: 'voice-utterance-0000000003' }),
    ]);
    // Neither is a user or assistant message the chat's agent would get.
    expect(
      (tab?.messages ?? []).filter((message) => message.role !== 'system'),
    ).toEqual([]);

    // A chat that isn't there takes no voice turns.
    await expect(
      restarted.service.commitVoiceTurn(
        { ...TARGET, chatId: 'missing' },
        { ...user, turnId: 'utterance-0000000002' },
      ),
    ).resolves.toBe(false);
    await restarted.repository.drainAll();
    await first.repository.drainAll();
  });

  it('keeps the person’s spoken yes or no between a proposal and its answer after a restart (CAN-8621)', async () => {
    const first = serviceOver(dir);
    await first.service.command({
      schemaVersion: 1,
      commandId: 'create-chat',
      ...SCOPE,
      command: {
        type: 'chat.create_tab',
        tabId: 'chat-1',
        title: 'Voice chat',
        providerType: 'claude',
        model: 'claude-opus-4-6',
      },
    });
    // Core's voice agent over this chat's real store, asking first.
    const replies = [
      { say: '', handoffTask: 'Run the test suite.' },
      { say: '', handoffTask: 'Deploy the app.' },
      { say: '', handoffTask: 'Open a pull request.' },
      { say: 'It is three in the afternoon.', handoffTask: '' },
    ];
    let ids = 0;
    const voiceHost: CoreVoiceConversationHost = {
      enabled: (): boolean => true,
      productName: 'Unstoppable Code',
      chatContext: (): Promise<{
        agentLabel: string;
        messages: [];
      }> => Promise.resolve({ agentLabel: 'the Orchestrator', messages: [] }),
      recordTurn: async (target, turn): Promise<void> => {
        await first.service.commitVoiceTurn(target, turn);
      },
      // The handed-off message stands in as a later row in the chat.
      sendHandoff: async (target, message): Promise<void> => {
        await first.service.commitVoiceTurn(target, {
          turnId: message.messageId,
          sessionId: 'handed-off-message',
          speaker: 'user',
          text: '(handed-off message)',
        });
      },
      handoffState: (): Promise<'running'> => Promise.resolve('running'),
      handoffReply: (): Promise<null> => Promise.resolve(null),
      sentMessageId: (): Promise<null> => Promise.resolve(null),
      runModel: <T>(request: {
        isResult: (value: unknown) => value is T;
      }): Promise<T> => {
        const value = {
          conversationSummary: '',
          handoffKind: 'task',
          ...replies.shift(),
        };
        return request.isResult(value)
          ? Promise.resolve(value)
          : Promise.reject(new Error('bad fake reply'));
      },
      handoffAsksFirst: (): Promise<boolean> => Promise.resolve(true),
      newId: (): string =>
        `generated-id-${String((ids += 1)).padStart(8, '0')}`,
      now: (): number => 1_786_104_000_000,
    };
    const { createCanopyDispatcher } = await import('@canopy/core-runtime');
    const { createCoreVoiceConversationHandlers } =
      await import('@canopy/core-runtime/voice');
    const { VOICE_CONVERSATION_INSTRUCTION_DEFINITIONS, VOICE_GRANTS } =
      await import('@canopy/protocol/canopy-core');
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: {},
        instructions: VOICE_CONVERSATION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: {},
        instructions:
          createCoreVoiceConversationHandlers(voiceHost).instructions,
        streams: {},
      },
    });
    const options = {
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'voice-mode-test',
        authorityId: 'local',
        interfaceKind: 'desktop' as const,
        grants: [VOICE_GRANTS.read, VOICE_GRANTS.write],
      },
    };
    const session = 'session-aaaaaaaaaaaaaaaa';
    let utterances = 0;
    const say = (
      text: string,
    ): Promise<{ handoff: { handoffId: string } | null }> =>
      dispatcher.instruction(
        'core.voice.agent.reply',
        {
          target: TARGET,
          sessionId: session,
          utteranceId: `utterance-${String((utterances += 1)).padStart(10, '0')}`,
          text,
        },
        options,
      );
    const answer = (
      handoffId: string,
      send: boolean,
      text: string,
    ): Promise<unknown> =>
      dispatcher.instruction(
        'core.voice.handoff.answer',
        {
          target: TARGET,
          sessionId: session,
          handoffId,
          answer: send ? 'send' : 'decline',
          spoken: {
            utteranceId: `utterance-${String((utterances += 1)).padStart(10, '0')}`,
            text,
          },
        },
        options,
      );

    const tests = await say('Run the tests.');
    await answer(tests.handoff?.handoffId ?? '', true, 'Yes, send it.');
    const deploy = await say('Deploy it.');
    await answer(deploy.handoff?.handoffId ?? '', false, 'No, not yet.');
    await say('Open a PR.');
    // Neither yes nor no: the proposal lapses and this is the next turn.
    await say('What time is it?');
    await first.repository.drainAll();

    const restarted = serviceOver(dir);
    const state = await restarted.repository.getState(SCOPE, {
      chatIds: ['chat-1'],
      fullTranscript: true,
    });
    const tab = state.tabsFile.tabs.find(
      (candidate) => candidate.id === 'chat-1',
    );
    const transcript = (tab?.messages ?? []).flatMap((message) =>
      message.blocks.flatMap((block) =>
        block.type === 'voice_turn' ? [`${block.speaker}: ${block.text}`] : [],
      ),
    );
    expect(transcript).toEqual([
      'user: Run the tests.',
      'agent: I can hand that to the Orchestrator: Run the test suite. Should I send it?',
      'user: Yes, send it.',
      'agent: Sent. The Orchestrator has it now.',
      'user: (handed-off message)',
      'user: Deploy it.',
      'agent: I can hand that to the Orchestrator: Deploy the app. Should I send it?',
      'user: No, not yet.',
      "agent: Okay, I won't send it.",
      'user: Open a PR.',
      'agent: I can hand that to the Orchestrator: Open a pull request. Should I send it?',
      'user: What time is it?',
      'agent: It is three in the afternoon.',
    ]);
    await restarted.repository.drainAll();
  });
});

function isCommitGuard(value: unknown): value is () => boolean {
  return typeof value === 'function';
}

describe('the desktop voice agent host (CAN-8468)', () => {
  beforeEach(() => {
    mockState.dispatched = [];
    mockState.committed = [];
    mockState.outcome = 'applied';
    mockState.workspaceType = 'multi-repo';
    mockState.replyModel = { model: 'claude-haiku' };
    mockState.replyChoices = [];
    mockState.replyScopes = [];
    mockState.modelError = null;
    mockState.bridges = new Map();
    mockState.handoffReads = 0;
  });

  async function host(): Promise<CoreVoiceConversationHost> {
    const { createDesktopVoiceAgentHost } = await import('../voice-agent-host');
    return createDesktopVoiceAgentHost();
  }

  it('sends a handoff as a normal message through the chat command path, as voice input', async () => {
    const voiceHost = await host();
    const VOICE_MODE_CALLER = (
      await import('../voice-mode-caller')
    ).voiceModeCaller();
    await voiceHost.sendHandoff(
      TARGET,
      {
        messageId: 'handoff-00000000001',
        text: 'Add dark mode.\n\nFrom a voice conversation: Dark mode.',
      },
      VOICE_MODE_CALLER,
    );
    expect(mockState.dispatched).toHaveLength(1);
    const [dispatched] = mockState.dispatched;
    expect(dispatched?.request).toMatchObject({
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      command: {
        type: 'chat.send_message',
        chatId: 'chat-1',
        userMessageId: 'handoff-00000000001',
        text: 'Add dark mode.\n\nFrom a voice conversation: Dark mode.',
        inputMode: 'voice',
      },
    });
    // This computer's voice mode calls as its person, who may write the chat.
    expect(dispatched?.caller).toEqual(VOICE_MODE_CALLER);
    expect(VOICE_MODE_CALLER).toMatchObject({
      principalId: 'local-desktop-user',
      interfaceKind: 'desktop',
    });
    expect(VOICE_MODE_CALLER.grants).toEqual(
      expect.arrayContaining([
        'core.voice.read',
        'core.voice.write',
        'core.chat.write',
      ]),
    );

    mockState.outcome = 'rejected';
    await expect(
      voiceHost.sendHandoff(
        TARGET,
        { messageId: 'handoff-00000000002', text: 'X' },
        VOICE_MODE_CALLER,
      ),
    ).rejects.toThrow('Not now.');
  });

  it('sends a handoff as the voice operation’s caller, with only that caller’s grants (CAN-8638)', async () => {
    const voiceHost = await host();
    const other: CanopyCallerDescriptor = {
      principalId: 'paired-phone-person',
      clientInstanceId: 'another-interface',
      authorityId: 'local-authority',
      interfaceKind: 'portal',
      grants: ['core.voice.write'],
    };
    await voiceHost.sendHandoff(
      TARGET,
      { messageId: 'handoff-00000000003', text: 'Add dark mode.' },
      other,
    );
    // Never widened to this computer's person or to chat write: the chat
    // command path checks the caller's own grants.
    expect(mockState.dispatched.at(-1)?.caller).toEqual(other);
  });

  it('sends a paired phone’s handoff as that phone’s input, held to its pairing (CAN-8781)', async () => {
    const voiceHost = await host();
    const { phoneCallCaller } = await import('../voice-mode-caller');
    mockState.bridges.set(7, { device: 'phone-1', authorized: true });
    const phone = phoneCallCaller({
      controllerDeviceId: 'phone-1',
      bridgeId: 7,
    });
    // The phone acts as itself on its bridge, as its other bridge calls do.
    expect(phone).toMatchObject({
      principalId: 'remote-device:phone-1',
      clientInstanceId: 'remote-bridge:7',
      interfaceKind: 'desktop',
    });
    await voiceHost.sendHandoff(
      TARGET,
      { messageId: 'handoff-00000000005', text: 'Add dark mode.' },
      phone,
    );
    const sent = mockState.dispatched.at(-1);
    expect(sent?.caller).toEqual(phone);
    expect(sent?.executionOptions).toMatchObject({
      remoteController: true,
      remoteInput: true,
      remoteSenderLabel: 'Pixel',
      remoteHoldOwner: 'hold-7',
    });
    const canCommit = sent?.executionOptions?.canCommitSend;
    if (!isCommitGuard(canCommit)) throw new Error('No commit guard.');
    expect(canCommit()).toBe(true);
    // Unpaired while the send is queued: it doesn't commit.
    mockState.bridges.set(7, { device: 'phone-1', authorized: false });
    expect(canCommit()).toBe(false);
  });

  it('refuses a phone’s chat reads, handoffs and voice turns once its pairing or bridge is gone (CAN-8781)', async () => {
    const voiceHost = await host();
    const { phoneCallCaller } = await import('../voice-mode-caller');
    const commitVoiceTurn = jest.fn(
      (_target: unknown, turn: unknown, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return Promise.resolve(false);
        mockState.committed.push(turn);
        return Promise.resolve(true);
      },
    );
    const spy = jest
      .spyOn(chatStateServiceModule, 'getChatStateService')
      .mockReturnValue(
        Object.assign(
          Object.create(ChatStateService.prototype) as ChatStateService,
          { commitVoiceTurn },
        ),
      );
    const turn = {
      turnId: 'utterance-0000000002',
      sessionId: 'session-bbbbbbbbbbbbbbbb',
      speaker: 'user' as const,
      text: 'Hello.',
    };
    const phone = phoneCallCaller({
      controllerDeviceId: 'phone-1',
      bridgeId: 7,
    });
    const refusedEverywhere = async (
      caller: CanopyCallerDescriptor,
    ): Promise<void> => {
      await expect(voiceHost.chatContext(TARGET, caller)).resolves.toBeNull();
      await expect(
        voiceHost.recordTurn(TARGET, turn, caller),
      ).rejects.toThrow();
      await expect(
        voiceHost.sendHandoff(
          TARGET,
          { messageId: 'handoff-00000000006', text: 'X' },
          caller,
        ),
      ).rejects.toBeInstanceOf(VoiceChatUnavailableError);
      // Nothing of a handed-off turn is read for it, so core never
      // summarizes the result for a lapsed phone.
      await expect(
        voiceHost.handoffState(TARGET, 'handoff-00000000006', caller),
      ).rejects.toBeInstanceOf(VoiceChatUnavailableError);
      await expect(
        voiceHost.handoffReply(TARGET, 'handoff-00000000006', caller),
      ).rejects.toBeInstanceOf(VoiceChatUnavailableError);
    };
    // Unpaired, on another device's bridge, with no live bridge, or naming
    // no well-formed bridge.
    mockState.bridges.set(7, { device: 'phone-1', authorized: false });
    await refusedEverywhere(phone);
    mockState.bridges.set(7, { device: 'phone-2', authorized: true });
    await refusedEverywhere(phone);
    mockState.bridges = new Map();
    await refusedEverywhere(phone);
    mockState.bridges.set(7, { device: 'phone-1', authorized: true });
    for (const clientInstanceId of [
      'remote-session:7',
      'remote-bridge:',
      'remote-bridge:0x7',
    ])
      await refusedEverywhere({ ...phone, clientInstanceId });
    expect(mockState.dispatched).toEqual([]);
    expect(mockState.committed).toEqual([]);
    expect(mockState.handoffReads).toBe(0);
    // Paired: the handed-off turn reads, and the turn saves, checked again
    // as it commits.
    await expect(
      voiceHost.handoffState(TARGET, 'handoff-00000000006', phone),
    ).resolves.toBe('running');
    await expect(
      voiceHost.handoffReply(TARGET, 'handoff-00000000006', phone),
    ).resolves.toBe('Done.');
    expect(mockState.handoffReads).toBe(2);
    await voiceHost.recordTurn(TARGET, turn, phone);
    expect(mockState.committed).toEqual([turn]);
    const guard = commitVoiceTurn.mock.calls.at(-1)?.[2];
    expect(guard?.()).toBe(true);
    mockState.bridges.set(7, { device: 'phone-1', authorized: false });
    expect(guard?.()).toBe(false);
    spy.mockRestore();
  });

  it('keeps a paired phone out of the Pipeline Editor, which takes voice only on this computer (CAN-8781)', async () => {
    const { voiceChatWritable } = await import('../voice-agent-host');
    const voiceHost = await host();
    const { phoneCallCaller, voiceModeCaller } =
      await import('../voice-mode-caller');
    const spy = jest
      .spyOn(chatStateServiceModule, 'getChatStateService')
      .mockReturnValue(
        Object.assign(
          Object.create(ChatStateService.prototype) as ChatStateService,
          {
            commitVoiceTurn: (_target: unknown, turn: unknown) => {
              mockState.committed.push(turn);
              return Promise.resolve(true);
            },
          },
        ),
      );
    const editors = [
      { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: 'w', chatId: 'c' },
      { projectId: 'p', worktreeId: PIPELINE_EDITOR_WORKTREE_ID, chatId: 'c' },
    ];
    const turn = {
      turnId: 'utterance-0000000003',
      sessionId: 'session-cccccccccccccccc',
      speaker: 'user' as const,
      text: 'Hello.',
    };
    mockState.bridges.set(7, { device: 'phone-1', authorized: true });
    const phone = phoneCallCaller({
      controllerDeviceId: 'phone-1',
      bridgeId: 7,
    });
    // A phone call can't start there, and its voice turns are refused.
    await expect(voiceChatWritable(TARGET)).resolves.toBe(true);
    for (const editor of editors) {
      await expect(voiceChatWritable(editor)).resolves.toBe(false);
      await expect(
        voiceHost.recordTurn(editor, turn, phone),
      ).rejects.toBeInstanceOf(VoiceChatUnavailableError);
    }
    expect(mockState.committed).toEqual([]);
    // This computer's voice mode still saves there.
    await voiceHost.recordTurn(editors[0] ?? TARGET, turn, voiceModeCaller());
    expect(mockState.committed).toEqual([turn]);
    spy.mockRestore();
  });

  it('gives the voice agent the chat and its earlier voice turns, and names the chat’s agent', async () => {
    const voiceHost = await host();
    const reader = (await import('../voice-mode-caller')).voiceModeCaller();
    await expect(voiceHost.chatContext(TARGET, reader)).resolves.toEqual({
      agentLabel: "the chat's agent",
      messages: [
        { role: 'user', text: 'Fix the flaky test.' },
        { role: 'voice-agent', text: "I've handed that to the chat's agent." },
      ],
    });
    mockState.workspaceType = 'cowork';
    await expect(voiceHost.chatContext(TARGET, reader)).resolves.toMatchObject({
      agentLabel: 'the Work agent',
    });
    await expect(
      voiceHost.chatContext({ ...TARGET, projectId: 'app-advisor' }, reader),
    ).resolves.toMatchObject({ agentLabel: 'the Orchestrator' });
    await expect(voiceHost.handoffAsksFirst()).resolves.toBe(true);
  });

  it('finds Home’s sent turn only among messages sent after it was heard', async () => {
    const { sentMessageIdIn } = await import('../voice-agent-host');
    const message = (
      id: string,
      timestamp: number,
      text: string,
    ): PersistedChatMessage => ({
      id,
      role: 'user',
      timestamp,
      blocks: [{ type: 'text', text }],
    });
    const question = "What's the weather in Raleigh?";
    // An older message with the same words never matches.
    expect(
      sentMessageIdIn([message('old', 100, question)], question, 1_000),
    ).toBeNull();
    // The exact text wins over one that only contains it.
    expect(
      sentMessageIdIn(
        [
          message('old', 100, question),
          message('draft', 1_200, `Before that, ${question}`),
          message('home', 1_100, `  ${question}\n`),
        ],
        question,
        1_000,
      ),
    ).toBe('home');
    // Home sent it after a draft: the message that contains it matches.
    expect(
      sentMessageIdIn(
        [message('draft', 1_200, `Also check this. ${question}`)],
        question,
        1_000,
      ),
    ).toBe('draft');
  });

  it('runs the voice agent model and says where to fix one that can’t run', async () => {
    const voiceHost = await host();
    const request = {
      target: TARGET,
      label: 'Voice mode reply',
      systemPrompt: 'Talk.',
      userMessage: 'Hi.',
      schema: { type: 'object' },
      isResult: (value: unknown): value is { say: string } =>
        typeof value === 'object' && value !== null && 'say' in value,
    };
    await expect(voiceHost.runModel(request)).resolves.toEqual({ say: 'Hi.' });
    // The voice agent model the Voice tab resolves, and no other.
    expect(mockState.replyChoices).toEqual([{ model: 'claude-haiku' }]);
    // Run as the chat's project: its organization's model policy and
    // billing apply, not Personal's.
    expect(mockState.replyScopes).toEqual([
      { workspaceId: 'project-1', worktreeId: 'worktree-1', chatId: 'chat-1' },
    ]);

    mockState.replyModel = null;
    await expect(voiceHost.runModel(request)).rejects.toEqual(
      new VoiceAgentUnavailableError(
        "Your voice agent model can't answer right now. Check Settings, Voice.",
      ),
    );
  });

  it('saves voice turns through the chat state service', async () => {
    const commitVoiceTurn = jest.fn((_target: unknown, turn: unknown) => {
      mockState.committed.push(turn);
      return Promise.resolve(true);
    });
    const spy = jest
      .spyOn(chatStateServiceModule, 'getChatStateService')
      .mockReturnValue(
        Object.assign(
          Object.create(ChatStateService.prototype) as ChatStateService,
          { commitVoiceTurn },
        ),
      );
    const voiceHost = await host();
    const turn = {
      turnId: 'utterance-0000000001',
      sessionId: 'session-aaaaaaaaaaaaaaaa',
      speaker: 'user' as const,
      text: 'Hello.',
    };
    const caller = (await import('../voice-mode-caller')).voiceModeCaller();
    await voiceHost.recordTurn(TARGET, turn, caller);
    expect(mockState.committed).toEqual([turn]);
    spy.mockRestore();
  });
});

describe('voice mode in the voice call (CAN-8468)', () => {
  /*
   * The voice call's local mode with the voice agent in core: a finished
   * utterance goes to core.voice.agent.reply for the session's chat (null
   * on Home until a chat opens), the reply is spoken, and a sent handoff
   * is followed by the call's interval (this.deps.timers.setInterval)
   * through core.voice.handoff.report, speaking each line once, until it is
   * done. Home's first turn, which Home sends as typed text to open the
   * chat, is found there through core.voice.handoff.follow and followed the
   * same way, so its answer is spoken too. Ending the call stops following
   * and closes the media. It opens without a spoken greeting, reporting it
   * is listening as soon as the window's microphone starts, so the composer
   * leaves its connecting state.
   */
  it('answers through core for its chat, speaks progress of a sent handoff, and stops following when it ends', async () => {
    const { VoiceCall } = await import('../../voice-call/call');
    const spoken: string[] = [];
    const pushed: unknown[] = [];
    const intervals: { callback: () => void; cleared: boolean }[] = [];
    const hooks: {
      asr?: (event: SpeechWorkerEvent) => void;
      media?: (event: VoiceMediaEvent) => void;
    } = {};
    const replies: { target: unknown; text: string }[] = [];
    const reports: string[] = [];
    const follows: { target: unknown; text: string; sentAfter: number }[] = [];
    const HOME_HANDOFF = 'home-turn-00000000000001';
    let mediaClosed = false;
    let clock = 1_000_000;
    const worker = (role: 'asr' | 'tts'): SpeechWorker => ({
      post: (command): void => {
        if (role === 'tts' && command.type === 'speak')
          spoken.push(command.text);
      },
      transfer: (): void => undefined,
      onEvent: (listener): void => {
        if (role === 'asr') hooks.asr = listener;
      },
      onExit: (): void => undefined,
      kill: (): void => undefined,
    });
    let ids = 0;
    const call = new VoiceCall(
      'call-aaaaaaaaaaaaaaaa',
      {
        controllerDeviceId: 'this-computer',
        bridgeId: 1,
        push: (event): void => {
          pushed.push(event);
        },
        isAuthorized: (): boolean => true,
        onGone: (): (() => void) => (): void => undefined,
      },
      {
        models: {
          asr: { root: '/models/asr', model: 'small' },
          tts: { root: '/models/tts', voice: 'af_heart' },
        },
        target: null,
        agent: {
          reply: (
            target,
            _sessionId,
            _utteranceId,
            text,
          ): Promise<VoiceAgentTurn> => {
            replies.push({ target, text });
            return Promise.resolve({
              say: "On it. I've handed that to the chat's agent.",
              handoff: {
                handoffId: 'handoff-0000000000000001',
                title: 'Add dark mode',
                request: 'Add dark mode.',
                status: 'sent',
              },
            });
          },
          answer: (): Promise<VoiceAgentTurn> =>
            Promise.reject(new Error('unused')),
          follow: (
            target,
            _sessionId,
            text,
            sentAfter,
          ): Promise<{
            handoffId: string;
            title: string;
            status: VoiceHandoffStatus;
          } | null> => {
            follows.push({ target, text, sentAfter });
            // The chat doesn't show Home's send at first.
            return Promise.resolve(
              follows.length === 1
                ? null
                : {
                    handoffId: HOME_HANDOFF,
                    title: 'Start a notes app',
                    status: 'sent',
                  },
            );
          },
          report: (
            _target,
            _sessionId,
            handoffId,
          ): Promise<{ status: VoiceHandoffStatus; say: string | null }> => {
            if (handoffId === HOME_HANDOFF)
              return Promise.resolve({
                status: 'done',
                say: 'Your notes app is ready.',
              });
            reports.push(handoffId);
            return Promise.resolve(
              reports.length === 1
                ? {
                    status: 'working',
                    say: "The chat's agent is working on Add dark mode.",
                  }
                : reports.length === 2
                  ? { status: 'working', say: null }
                  : { status: 'done', say: 'Add dark mode is done.' },
            );
          },
        },
        openMedia: (): Promise<VoiceMediaWindow> =>
          Promise.reject(new Error('unused')),
        startSpeech: (): Promise<SpeechEngines> =>
          Promise.resolve({
            asr: worker('asr'),
            tts: worker('tts'),
            mediaPorts: {
              asr: {} as Electron.MessagePortMain,
              tts: {} as Electron.MessagePortMain,
            },
            close: (): void => undefined,
          }),
        newId: (): string =>
          `generated-${String((ids += 1)).padStart(12, '0')}`,
        timers: {
          setTimeout: (): NodeJS.Timeout => setTimeout(() => undefined, 0),
          clearTimeout: (): void => undefined,
          setInterval: (callback): NodeJS.Timeout => {
            const entry = { callback, cleared: false };
            intervals.push(entry);
            return setTimeout(() => undefined, 0);
          },
          clearInterval: (): void => {
            const followed = intervals.at(-1);
            if (followed) followed.cleared = true;
          },
          now: (): number => clock,
        },
        log: (): void => undefined,
      },
    );
    const started = call.startLocal({
      send: (command): void => {
        if (command.type === 'local-stop') mediaClosed = true;
      },
      attachPorts: (): void => undefined,
      // The window's media reports to every listener: the start's own and
      // the call's.
      onEvent: (listener): void => {
        const earlier = hooks.media;
        hooks.media = (event): void => {
          earlier?.(event);
          listener(event);
        };
      },
      onGone: (): void => undefined,
      close: (): void => {
        mediaClosed = true;
      },
    });
    await flushAll();
    hooks.media?.({ type: 'local-started' });
    await started;
    expect(spoken).toEqual([]);
    expect(
      pushed.some(
        (event) =>
          typeof event === 'object' &&
          event !== null &&
          'kind' in event &&
          event.kind === 'state' &&
          'state' in event &&
          event.state === 'listening',
      ),
    ).toBe(true);
    // Home: no chat yet, so core isn't asked. The first turn starts a chat;
    // a turn before it opens is asked again rather than dropped silently.
    hooks.asr?.({ type: 'final', text: 'Start a todo app.' });
    await flushAll();
    // The window says Home's send started (CAN-8638).
    call.homeSend('started');
    await flushAll();
    hooks.asr?.({ type: 'final', text: 'Make it blue.' });
    await flushAll();
    expect(replies).toEqual([]);
    expect(spoken.join(' ')).toContain('On it.');
    expect(spoken.join(' ')).toContain(
      "One moment, the chat's still opening. Say that again once it's open.",
    );
    // The window stops waiting after the same handover window and sends the
    // next turn as Home's first again; main says so too.
    clock += 20_001;
    hooks.asr?.({ type: 'final', text: 'Start a notes app.' });
    await flushAll();
    call.homeSend('started');
    await flushAll();
    expect(spoken.filter((line) => line === 'On it.')).toHaveLength(2);

    // The chat opened with Home's latest first turn: core finds it there
    // (asked again while the send lands) and follows it to its answer.
    call.retarget(TARGET);
    const homeFollow = intervals.at(-1);
    homeFollow?.callback();
    await flushAll();
    homeFollow?.callback();
    await flushAll();
    expect(follows).toEqual([
      // Only a message sent after the person said it may match.
      { target: TARGET, text: 'Start a notes app.', sentAfter: 1_020_001 },
      { target: TARGET, text: 'Start a notes app.', sentAfter: 1_020_001 },
    ]);
    expect(homeFollow?.cleared).toBe(true);
    const homeReport = intervals.at(-1);
    expect(homeReport).not.toBe(homeFollow);
    homeReport?.callback();
    await flushAll();
    expect(homeReport?.cleared).toBe(true);

    hooks.asr?.({ type: 'final', text: 'Add dark mode to the settings.' });
    await flushAll();
    expect(replies).toEqual([
      { target: TARGET, text: 'Add dark mode to the settings.' },
    ]);
    expect(spoken.join(' ')).toContain(
      "On it. I've handed that to the chat's agent.",
    );

    // The follow interval reports progress, each line once, until done.
    const follow = intervals.at(-1);
    expect(follow).toBeDefined();
    for (let i = 0; i < 3; i += 1) {
      follow?.callback();
      await flushAll();
    }
    expect(reports).toEqual([
      'handoff-0000000000000001',
      'handoff-0000000000000001',
      'handoff-0000000000000001',
    ]);
    expect(
      pushed.flatMap((event) =>
        typeof event === 'object' &&
        event !== null &&
        'kind' in event &&
        event.kind === 'handoff' &&
        'status' in event
          ? [event.status]
          : [],
      ),
    ).toEqual(['done', 'sent', 'working', 'working', 'done']);
    expect(follow?.cleared).toBe(true);

    call.end('hangup');
    expect(mediaClosed).toBe(true);
  });
});

describe('voice mode on Home when its turn is hard to follow (CAN-8468)', () => {
  /*
   * Home's first spoken turn opens a chat and is followed there. A chat
   * that opens after Home's wait isn't that turn's; a turn that opens no
   * chat says so; a follow that never answers still ends in a spoken line;
   * and a handoff core already finished isn't followed again.
   */
  type FollowResult = {
    handoffId: string;
    title: string;
    status: VoiceHandoffStatus;
  } | null;

  async function homeCall(follow: () => Promise<FollowResult>): Promise<{
    call: VoiceCall;
    spoken: string[];
    intervals: { callback: () => void; cleared: boolean }[];
    logs: string[];
    reports: string[];
    follows: number[];
    tick: (ms: number) => Promise<void>;
    heard: (text: string) => Promise<void>;
  }> {
    const { VoiceCall: Call } = await import('../../voice-call/call');
    const spoken: string[] = [];
    const utterances: string[] = [];
    const intervals: { callback: () => void; cleared: boolean }[] = [];
    const logs: string[] = [];
    const reports: string[] = [];
    const follows: number[] = [];
    const hooks: {
      asr?: (event: SpeechWorkerEvent) => void;
      media?: (event: VoiceMediaEvent) => void;
    } = {};
    let clock = 2_000_000;
    let ids = 0;
    const worker = (role: 'asr' | 'tts'): SpeechWorker => ({
      post: (command): void => {
        if (role === 'tts' && command.type === 'speak') {
          spoken.push(command.text);
          utterances.push(command.id);
        }
      },
      transfer: (): void => undefined,
      onEvent: (listener): void => {
        if (role === 'asr') hooks.asr = listener;
      },
      onExit: (): void => undefined,
      kill: (): void => undefined,
    });
    const call = new Call(
      'call-bbbbbbbbbbbbbbbb',
      {
        controllerDeviceId: 'this-computer',
        bridgeId: 1,
        push: (): void => undefined,
        isAuthorized: (): boolean => true,
        onGone: (): (() => void) => (): void => undefined,
      },
      {
        models: {
          asr: { root: '/models/asr', model: 'small' },
          tts: { root: '/models/tts', voice: 'af_heart' },
        },
        target: null,
        agent: {
          reply: (): Promise<VoiceAgentTurn> =>
            Promise.reject(new Error('unused')),
          answer: (): Promise<VoiceAgentTurn> =>
            Promise.reject(new Error('unused')),
          follow: (
            _target,
            _sessionId,
            _text,
            sentAfter,
          ): Promise<FollowResult> => {
            follows.push(sentAfter);
            return follow();
          },
          report: (
            _target,
            _sessionId,
            handoffId,
          ): Promise<{
            status: VoiceHandoffStatus;
            say: string | null;
          } | null> => {
            reports.push(handoffId);
            return Promise.resolve(null);
          },
        },
        openMedia: (): Promise<VoiceMediaWindow> =>
          Promise.reject(new Error('unused')),
        startSpeech: (): Promise<SpeechEngines> =>
          Promise.resolve({
            asr: worker('asr'),
            tts: worker('tts'),
            mediaPorts: {
              asr: {} as Electron.MessagePortMain,
              tts: {} as Electron.MessagePortMain,
            },
            close: (): void => undefined,
          }),
        newId: (): string => `home-${String((ids += 1)).padStart(12, '0')}`,
        timers: {
          setTimeout: (): NodeJS.Timeout => setTimeout(() => undefined, 0),
          clearTimeout: (): void => undefined,
          setInterval: (callback): NodeJS.Timeout => {
            intervals.push({ callback, cleared: false });
            return setTimeout(() => undefined, 0);
          },
          clearInterval: (): void => {
            const last = intervals.at(-1);
            if (last) last.cleared = true;
          },
          now: (): number => clock,
        },
        log: (message): void => {
          logs.push(message);
        },
      },
    );
    const started = call.startLocal({
      send: (): void => undefined,
      attachPorts: (): void => undefined,
      onEvent: (listener): void => {
        const earlier = hooks.media;
        hooks.media = (event): void => {
          earlier?.(event);
          listener(event);
        };
      },
      onGone: (): void => undefined,
      close: (): void => undefined,
    });
    await flushAll();
    hooks.media?.({ type: 'local-started' });
    await started;
    // Every phrase so far finished playing, and the person is quiet.
    const finishSpeech = (): void => {
      for (const id of utterances.splice(0))
        hooks.media?.({ type: 'utterance-done', id });
    };
    return {
      call,
      spoken,
      intervals,
      logs,
      reports,
      follows,
      tick: async (ms: number): Promise<void> => {
        clock += ms;
        finishSpeech();
        // The call's one-second tick (pending lines and Home's wait).
        intervals[1]?.callback();
        await flushAll();
      },
      heard: async (text: string): Promise<void> => {
        hooks.asr?.({ type: 'final', text });
        await flushAll();
      },
    };
  }

  it('reports a Home turn that opened no chat, and never follows one that opened late', async () => {
    const home = await homeCall(() => Promise.resolve(null));
    await home.heard('Start a todo app.');
    home.call.homeSend('started');
    await flushAll();
    expect(home.spoken).toContain('On it.');
    // Home's wait lapses with no chat: the promise of an answer is withdrawn.
    await home.tick(20_001);
    await home.tick(1_000);
    expect(home.spoken).toContain(
      "I couldn't open a chat for that. Try saying it again.",
    );
    // A chat that opens afterwards wasn't that turn's: nothing is followed.
    const before = home.intervals.length;
    home.call.retarget(TARGET);
    expect(home.intervals).toHaveLength(before);
    expect(home.follows).toEqual([]);
  });

  it('waits for Home’s send before promising an answer, and hears the next turn as Home’s first after a blocked send (CAN-8638)', async () => {
    // The reply waits for the window's home-send report; the call's report
    // timer (this.deps.timers.setTimeout) settles it as blocked if none comes.
    const home = await homeCall(() => Promise.resolve(null));
    const blocked =
      "I couldn't start a chat for that. Check Home, then say it again.";
    await home.heard('Start a todo app.');
    // Nothing is promised before Home says whether its send started.
    expect(home.spoken).toEqual([]);
    home.call.homeSend('blocked');
    await flushAll();
    expect(home.spoken).toEqual([blocked]);

    // Blocked: the next turn is Home's first again, not "still opening".
    await home.tick(1_000);
    await home.heard('Start a notes app.');
    expect(home.spoken.join(' ')).not.toContain('still opening');
    home.call.homeSend('started');
    await flushAll();
    expect(home.spoken.at(-1)).toBe('On it.');

    // A send that started, then failed before any chat opened.
    home.call.homeSend('blocked');
    await home.tick(1_000);
    expect(home.spoken.at(-1)).toBe(blocked);
    await home.heard('Start a notes app again.');
    expect(home.spoken.join(' ')).not.toContain('still opening');
    home.call.homeSend('started');
    await flushAll();
    expect(home.spoken.at(-1)).toBe('On it.');
    // The chat it opened follows that turn.
    home.call.retarget(TARGET);
    home.intervals.at(-1)?.callback();
    await flushAll();
    expect(home.follows).toHaveLength(1);
  });

  it('still says so when a follow never answers, and skips a handoff core already finished', async () => {
    // A read that never returns.
    const hung = await homeCall(() => new Promise<FollowResult>(() => {}));
    await hung.heard('What is the weather in Raleigh?');
    hung.call.homeSend('started');
    await flushAll();
    hung.call.retarget(TARGET);
    const homeFollow = hung.intervals.at(-1);
    homeFollow?.callback();
    await flushAll();
    expect(hung.follows).toHaveLength(1);
    await hung.tick(60_001);
    homeFollow?.callback();
    await flushAll();
    expect(homeFollow?.cleared).toBe(true);
    expect(hung.logs).toContain(
      'Voice mode could not find Home’s turn in its chat',
    );
    await hung.tick(1_000);
    expect(hung.spoken).toContain(
      "I can't follow that one from here. The answer will be in the chat.",
    );

    // Core already finished following it: nothing new to follow or report.
    const done = await homeCall(() =>
      Promise.resolve({
        handoffId: 'home-turn-00000000000002',
        title: 'What is the weather',
        status: 'done',
      }),
    );
    await done.heard('What is the weather in Raleigh?');
    done.call.homeSend('started');
    await flushAll();
    done.call.retarget(TARGET);
    const follow = done.intervals.at(-1);
    follow?.callback();
    await flushAll();
    expect(follow?.cleared).toBe(true);
    expect(done.intervals.at(-1)).toBe(follow);
    expect(done.reports).toEqual([]);
  });
});

async function conversationWith(
  agent: NonNullable<ConversationPorts['agent']>,
  now: () => number = (): number => 0,
): Promise<{
  conversation: VoiceConversation;
  events: ConversationEvent[];
  spoken: string[];
}> {
  const conversationModule = await import('../../voice-call/conversation');
  const events: ConversationEvent[] = [];
  const spoken: string[] = [];
  let ids = 0;
  const conversation = new conversationModule.VoiceConversation({
    agent,
    speak: (_id, text): void => {
      spoken.push(text);
    },
    stopSpeaking: (): void => undefined,
    emit: (event): void => {
      events.push(event);
    },
    newId: (): string => `id-${String((ids += 1))}`,
    now,
  });
  return { conversation, events, spoken };
}

const handoffs = (events: readonly ConversationEvent[]): string[] =>
  events.flatMap((event) =>
    event.kind === 'handoff' ? [`${event.handoffId}:${event.status}`] : [],
  );

describe('voice mode turns that the person cuts off (CAN-8468)', () => {
  interface Deferred {
    resolve(turn: VoiceAgentTurn): void;
  }

  it('still reports a handoff core sent while the person spoke over the reply, so it is followed', async () => {
    const pending: Deferred[] = [];
    const { conversation, events, spoken } = await conversationWith({
      reply: (): Promise<VoiceAgentTurn> =>
        new Promise((resolve) => pending.push({ resolve })),
      answer: (): Promise<VoiceAgentTurn> =>
        Promise.reject(new Error('unused')),
    });

    const turn = conversation.final('Add dark mode to the settings.');
    await flushAll();
    expect(conversation.currentState).toBe('thinking');
    conversation.stopSpeaking();
    pending[0]?.resolve({
      say: "On it. I've handed that to the chat's agent.",
      handoff: {
        handoffId: 'handoff-0000000000000001',
        title: 'Add dark mode',
        request: 'Add dark mode.',
        status: 'sent',
      },
    });
    await turn;
    await flushAll();

    // The reply the person cut off stays unspoken, but the call learns the
    // work was sent, which is what starts following it.
    expect(spoken).toEqual([]);
    expect(handoffs(events)).toEqual(['handoff-0000000000000001:sent']);
  });

  it('keeps the proposal when a confirmed send fails, so a second yes tries again', async () => {
    const answers: boolean[] = [];
    const proposal = {
      handoffId: 'handoff-0000000000000002',
      title: 'Run the tests',
      request: 'Run the tests.',
    };
    const { conversation, events } = await conversationWith({
      reply: (): Promise<VoiceAgentTurn> =>
        Promise.resolve({
          say: 'I can hand that over. Should I send it?',
          handoff: { ...proposal, status: 'proposed' },
        }),
      answer: (_handoffId, send): Promise<VoiceAgentTurn> => {
        answers.push(send);
        return Promise.resolve({
          say:
            answers.length === 1
              ? "I couldn't send that. Say yes to try again."
              : 'Sent.',
          handoff: {
            ...proposal,
            status: answers.length === 1 ? 'failed' : 'sent',
          },
        });
      },
    });

    await conversation.final('Run the tests.');
    await conversation.final('Yes.');
    await flushAll();
    await conversation.final('Okay.');
    await flushAll();

    expect(answers).toEqual([true, true]);
    expect(handoffs(events)).toEqual([
      'handoff-0000000000000002:proposed',
      'handoff-0000000000000002:failed',
      'handoff-0000000000000002:sent',
    ]);
  });

  it('keeps the proposal when a failed confirmed send’s reply is talked over', async () => {
    const proposal = {
      handoffId: 'handoff-0000000000000003',
      title: 'Run the tests',
      request: 'Run the tests.',
    };
    const answers: Deferred[] = [];
    const { conversation, events } = await conversationWith({
      reply: (): Promise<VoiceAgentTurn> =>
        Promise.resolve({
          say: 'I can hand that over. Should I send it?',
          handoff: { ...proposal, status: 'proposed' },
        }),
      answer: (): Promise<VoiceAgentTurn> =>
        new Promise((resolve) => answers.push({ resolve })),
    });

    await conversation.final('Run the tests.');
    void conversation.final('Yes.');
    await flushAll();
    conversation.stopSpeaking();
    answers[0]?.resolve({
      say: "I couldn't send that. Say yes to try again.",
      handoff: { ...proposal, status: 'failed' },
    });
    await flushAll();
    void conversation.final('Okay.');
    await flushAll();

    expect(answers).toHaveLength(2);
    expect(handoffs(events)).toEqual([
      'handoff-0000000000000003:proposed',
      'handoff-0000000000000003:failed',
    ]);
  });

  it('speaks a result that arrived while the person talked once they stop, even when nothing else is said', async () => {
    let clock = 10_000;
    const { conversation, spoken } = await conversationWith(
      {
        reply: (): Promise<VoiceAgentTurn> =>
          Promise.reject(new Error('unused')),
        answer: (): Promise<VoiceAgentTurn> =>
          Promise.reject(new Error('unused')),
      },
      () => clock,
    );

    // The person is mid-sentence when the handed-off answer arrives.
    conversation.partial('and also maybe');
    conversation.announce("It's sunny and seventy degrees in Raleigh.");
    conversation.speakPending();
    expect(spoken).toEqual([]);

    // They trail off without finishing a turn: the answer still plays.
    clock += 2_000;
    conversation.speakPending();
    expect(spoken).toEqual(["It's sunny and seventy degrees in Raleigh."]);
    conversation.speakPending();
    expect(spoken).toHaveLength(1);
  });
});

describe('voice mode’s answers to a proposal (CAN-8621)', () => {
  it('passes what the person said with their yes or no, so core saves it, and nothing for a button answer', async () => {
    const answers: { send: boolean; spoken: string | undefined }[] = [];
    let proposals = 0;
    const { conversation } = await conversationWith({
      reply: (): Promise<VoiceAgentTurn> =>
        Promise.resolve({
          say: 'I can hand that over. Should I send it?',
          handoff: {
            handoffId: `handoff-000000000000000${String((proposals += 1))}`,
            title: 'Run the tests',
            request: 'Run the tests.',
            status: 'proposed',
          },
        }),
      answer: (handoffId, send, _signal, spoken): Promise<VoiceAgentTurn> => {
        answers.push({ send, spoken });
        return Promise.resolve({
          say: send ? 'Sent.' : "Okay, I won't send it.",
          handoff: {
            handoffId,
            title: 'Run the tests',
            request: 'Run the tests.',
            status: send ? 'sent' : 'declined',
          },
        });
      },
    });

    await conversation.final('Run the tests.');
    await conversation.final('Yes, send it.');
    await flushAll();
    await conversation.final('Run them again.');
    await conversation.final('No, not yet.');
    await flushAll();
    await conversation.final('Run them once more.');
    conversation.confirmHandoff('handoff-0000000000000003');
    await flushAll();

    expect(answers).toEqual([
      { send: true, spoken: 'Yes, send it.' },
      { send: false, spoken: 'No, not yet.' },
      { send: true, spoken: undefined },
    ]);
  });
});

describe('voice mode’s recognition model (CAN-8468)', () => {
  /*
   * The speech engine voice mode hears with (moonshine-wasm) loads a fixed
   * set of model files. Off Linux the desktop installs a recognition model
   * holding exactly the files the engine asks for; Linux keeps the model its
   * dictation helper reads, and doesn't offer voice mode yet.
   */
  it('installs, off Linux, a model whose files the speech engine reads', async () => {
    const { desktopSpeechModel } = await import('../speech-model-source');
    const { manifestFileNames } =
      await import('../../voice-call/moonshine-runtime');
    const { DEFAULT_SPEECH_MODEL } =
      await import('@canopy/core-runtime/dictation');
    // The engine is an ES module Jest's loader can't run: ask plain Node,
    // loading it as the speech worker does.
    const manifest = execFileSync(
      process.execPath,
      [
        '-e',
        `const { dirname, join } = require('node:path');
         const dist = dirname(require.resolve('@moonshine-ai/moonshine-wasm/moonshine.mjs'));
         const m = require(join(dist, 'index.js'));
         m.loadMoonshineModule().then((engine) => process.stdout.write(
           engine.sttDependencies('en', String(m.ModelArch.MediumStreaming), false)));`,
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
    const wanted = manifestFileNames(manifest).sort();

    for (const os of ['darwin', 'win32']) {
      const model = desktopSpeechModel(os);
      expect(model.architecture).toBe('medium-streaming');
      expect(
        model.files.map((file) => file.path.split('/').at(-1)).sort(),
      ).toEqual(wanted);
    }
    expect(desktopSpeechModel('linux')).toBe(DEFAULT_SPEECH_MODEL);
  });
});

describe('dictation on voice mode’s speech engine (macOS)', () => {
  /*
   * macOS dictation runs voice mode's Moonshine engine in a speech worker
   * on the same recognition model, one take at a time: the composer hears
   * `interim` as words arrive, then `final` and `stopped` once the take's
   * audio ends. A cancelled take reports nothing, and the model stays
   * loaded for the next take.
   */
  type Fake = {
    posted: SpeechWorkerCommand[];
    killed: boolean;
    emit(event: SpeechWorkerEvent): void;
    exit(): void;
    failReady(): void;
    resolveReady(): void;
  };

  async function dictationWith(
    model: AsrModelFiles | null,
    finishTimeoutMs = 1_000,
  ): Promise<{
    dictation: MoonshineDictation;
    events: VoiceEventPayload[];
    workers: Fake[];
    setModel: (next: AsrModelFiles | null) => void;
  }> {
    const { MoonshineDictation } = await import('../moonshine-dictation');
    const events: VoiceEventPayload[] = [];
    const workers: Fake[] = [];
    let current = model;
    const dictation = new MoonshineDictation({
      resolveModel: (): Promise<AsrModelFiles | null> =>
        Promise.resolve(current),
      fork: (): ForkedSpeechWorker => {
        const listeners = new Set<(event: SpeechWorkerEvent) => void>();
        const exits = new Set<() => void>();
        let rejectReady: (error: Error) => void = () => undefined;
        let resolveReady: () => void = () => undefined;
        const ready = new Promise<void>((resolve, reject) => {
          resolveReady = resolve;
          rejectReady = reject;
        });
        const fake: Fake = {
          posted: [],
          killed: false,
          emit: (event): void =>
            listeners.forEach((listener) => listener(event)),
          exit: (): void => exits.forEach((listener) => listener()),
          failReady: (): void => rejectReady(new Error('model failed')),
          resolveReady: (): void => resolveReady(),
        };
        workers.push(fake);
        return {
          ready,
          worker: {
            post: (command): void => {
              fake.posted.push(command);
            },
            transfer: (): void => undefined,
            onEvent: (listener): void => {
              listeners.add(listener);
            },
            onExit: (listener): void => {
              exits.add(listener);
            },
            kill: (): void => {
              fake.killed = true;
            },
          },
        };
      },
      emit: (event): void => {
        events.push(event);
      },
      finishTimeoutMs,
    });
    return {
      dictation,
      events,
      workers,
      setModel: (next): void => {
        current = next;
      },
    };
  }

  const RECOGNITION: AsrModelFiles = {
    root: '/models/recognition',
    model: 'medium',
  };

  it('streams a take’s words, then its final transcript once it stops', async () => {
    const { dictation, events, workers } = await dictationWith({
      root: '/models/recognition',
      model: 'medium',
    });
    await dictation.start('take-1');
    const pcm = Buffer.alloc(3200);
    pcm.writeInt16LE(16384, 0);
    dictation.pushAudio('take-1', pcm);
    const [worker] = workers;
    expect(worker?.posted[0]).toEqual({ type: 'take', take: 1 });
    const audio = worker?.posted[1];
    expect(audio?.type === 'audio' && audio.samples[0]).toBeCloseTo(0.5);
    worker?.emit({
      type: 'transcript',
      take: 1,
      text: 'run the',
      final: false,
    });
    dictation.stop('take-1');
    expect(worker?.posted.at(-1)).toEqual({ type: 'finish', take: 1 });
    worker?.emit({
      type: 'transcript',
      take: 1,
      text: 'Run the upload test.',
      final: true,
    });
    expect(events).toEqual([
      { type: 'interim', sessionId: 'take-1', text: 'run the' },
      { type: 'final', sessionId: 'take-1', text: 'Run the upload test.' },
      { type: 'stopped', sessionId: 'take-1' },
    ]);
  });

  it('keeps the model loaded for the next take, and never reports a cancelled one', async () => {
    const { dictation, events, workers } = await dictationWith({
      root: '/models/recognition',
      model: 'medium',
    });
    await dictation.start('take-1');
    dictation.cancel('take-1');
    await dictation.start('take-2');
    expect(workers).toHaveLength(1);
    expect(workers[0]?.posted).toEqual([
      { type: 'take', take: 1 },
      { type: 'discard', take: 1 },
      { type: 'take', take: 2 },
    ]);
    workers[0]?.emit({ type: 'transcript', take: 1, text: 'old', final: true });
    expect(events).toEqual([]);
    await expect(dictation.start('take-3')).rejects.toThrow('already active');
  });

  it('says to download the model when none is installed, and reports an engine that stops', async () => {
    const missing = await dictationWith(null);
    await expect(missing.dictation.start('take-1')).rejects.toThrow(
      'Download the speech model',
    );
    expect(missing.workers).toHaveLength(0);

    const { dictation, events, workers } = await dictationWith({
      root: '/models/recognition',
      model: 'medium',
    });
    await dictation.start('take-1');
    workers[0]?.exit();
    expect(events.map(({ type, sessionId }) => [type, sessionId])).toEqual([
      ['error', 'take-1'],
    ]);
    await dictation.start('take-2');
    expect(workers).toHaveLength(2);
    dictation.shutdown();
    expect(workers[1]?.killed).toBe(true);
  });

  it('finishes a take stopped while it was still starting', async () => {
    const { dictation, workers } = await dictationWith(RECOGNITION);
    const starting = dictation.start('take-1');
    dictation.stop('take-1');
    await starting;
    expect(workers[0]?.posted).toEqual([
      { type: 'take', take: 1 },
      { type: 'finish', take: 1 },
    ]);
  });

  it('fails a take whose engine never loads or never answers, and starts fresh', async () => {
    jest.useFakeTimers();
    try {
      const { dictation, events, workers } = await dictationWith(RECOGNITION);
      await dictation.start('take-1');
      workers[0]?.failReady();
      await flushAll();
      expect(events.map(({ type, sessionId }) => [type, sessionId])).toEqual([
        ['error', 'take-1'],
      ]);
      expect(workers[0]?.killed).toBe(true);

      await dictation.start('take-2');
      expect(workers).toHaveLength(2);
      workers[1]?.resolveReady();
      await flushAll();
      dictation.stop('take-2');
      jest.advanceTimersByTime(1_000);
      expect(events.map(({ type, sessionId }) => [type, sessionId])).toEqual([
        ['error', 'take-1'],
        ['error', 'take-2'],
      ]);
      expect(workers[1]?.killed).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('starts the next take once a stopped one has its words, instead of refusing', async () => {
    const { dictation, events, workers } = await dictationWith(RECOGNITION);
    await dictation.start('take-1');
    dictation.stop('take-1');
    const next = dictation.start('take-2');
    await flushAll();
    expect(workers[0]?.posted).toEqual([
      { type: 'take', take: 1 },
      { type: 'finish', take: 1 },
    ]);
    workers[0]?.emit({
      type: 'transcript',
      take: 1,
      text: 'first',
      final: true,
    });
    await next;
    expect(workers[0]?.posted.at(-1)).toEqual({ type: 'take', take: 2 });
    expect(events.map(({ type }) => type)).toEqual(['final', 'stopped']);
  });

  it('gives up on a stopped take whose words are late, so the next take starts', async () => {
    jest.useFakeTimers();
    try {
      const { dictation, events, workers } = await dictationWith(RECOGNITION);
      await dictation.start('take-1');
      workers[0]?.resolveReady();
      await flushAll();
      dictation.stop('take-1');
      const next = dictation.start('take-2');
      await jest.advanceTimersByTimeAsync(5_000);
      await next;
      expect(events.map(({ type, sessionId }) => [type, sessionId])).toEqual([
        ['error', 'take-1'],
      ]);
      expect(workers[0]?.killed).toBe(true);
      expect(workers[1]?.posted).toEqual([{ type: 'take', take: 2 }]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('lets a take stopped during a slow first load wait for the load before its deadline', async () => {
    jest.useFakeTimers();
    try {
      const { dictation, events, workers } = await dictationWith(RECOGNITION);
      await dictation.start('take-1');
      dictation.stop('take-1');
      jest.advanceTimersByTime(5_000);
      expect(events).toEqual([]);
      workers[0]?.resolveReady();
      await flushAll();
      jest.advanceTimersByTime(1_000);
      expect(events.map(({ type, sessionId }) => [type, sessionId])).toEqual([
        ['error', 'take-1'],
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds a new take’s wait on one stopped during a slow first load, and keeps the load', async () => {
    jest.useFakeTimers();
    try {
      const { dictation, events, workers } = await dictationWith(RECOGNITION);
      await dictation.start('take-1');
      dictation.stop('take-1');
      const next = dictation.start('take-2');
      await jest.advanceTimersByTimeAsync(5_000);
      await next;
      expect(events.map(({ type, sessionId }) => [type, sessionId])).toEqual([
        ['error', 'take-1'],
      ]);
      expect(workers).toHaveLength(1);
      expect(workers[0]?.killed).toBe(false);
      expect(workers[0]?.posted).toEqual([
        { type: 'take', take: 1 },
        { type: 'finish', take: 1 },
        { type: 'discard', take: 1 },
        { type: 'take', take: 2 },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives a stopped take its full time back when the start waiting on it is cancelled', async () => {
    jest.useFakeTimers();
    try {
      const { dictation, events, workers } = await dictationWith(
        RECOGNITION,
        60_000,
      );
      await dictation.start('take-1');
      workers[0]?.resolveReady();
      await flushAll();
      dictation.stop('take-1');
      void dictation.start('take-2');
      await flushAll();
      dictation.cancel('take-2');
      await jest.advanceTimersByTimeAsync(10_000);
      expect(events).toEqual([]);
      workers[0]?.emit({
        type: 'transcript',
        take: 1,
        text: 'first',
        final: true,
      });
      expect(events.map(({ type }) => type)).toEqual(['final', 'stopped']);
      expect(workers[0]?.killed).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('says the engine couldn’t start when its model fails to load', async () => {
    const { dictation, events, workers } = await dictationWith(RECOGNITION);
    await dictation.start('take-1');
    workers[0]?.emit({ type: 'error', code: 'model_load_failed' });
    expect(events).toEqual([
      {
        type: 'error',
        sessionId: 'take-1',
        message: "The speech engine couldn't start. Try again.",
      },
    ]);
  });

  it('loads the engine again for a new model version', async () => {
    const { dictation, workers, setModel } = await dictationWith(RECOGNITION);
    await dictation.start('take-1');
    dictation.cancel('take-1');
    setModel({ root: '/models/recognition-2', model: 'medium' });
    await dictation.start('take-2');
    expect(workers).toHaveLength(2);
    expect(workers[0]?.killed).toBe(true);
    expect(workers[1]?.posted).toEqual([{ type: 'take', take: 2 }]);
  });
});

async function flushAll(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}
