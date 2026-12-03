import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ChatCommandRequest,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { VoiceAgentUnavailableError } from '@canopy/core-runtime/voice';
import type { VoiceMediaEvent } from '@canopy/desktop-shared/voice-call/media-channels';
import type { SpeechEngines, SpeechWorker } from '../../voice-call/speech-host';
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
import type { SpeechWorkerEvent } from '../../voice-call/speech-protocol';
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
  dispatched: [] as { request: ChatCommandRequest; caller: unknown }[],
  outcome: 'applied' as 'applied' | 'rejected',
  committed: [] as unknown[],
  workspaceType: 'multi-repo' as string,
  replyModel: { model: 'claude-haiku' } as { model: string } | null,
  replyPurpose: [] as string[],
  replyScopes: [] as unknown[],
  modelError: null as Error | null,
  preferences: { voiceHandoffAsksFirst: true } as Record<string, unknown>,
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
    options: { caller: unknown },
  ): Promise<unknown> => {
    mockState.dispatched.push({ request, caller: options.caller });
    return Promise.resolve({
      commandId: request.commandId,
      revision: 1,
      outcome: mockState.outcome,
      ...(mockState.outcome === 'rejected' ? { reason: 'Not now.' } : {}),
    });
  },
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
    readChatTurnStatus: (): Promise<string> => Promise.resolve('running'),
  }),
);
jest.mock('../../voice-call/handoff-reply', (): unknown => ({
  readHandoffReply: (): Promise<string> => Promise.resolve('Done.'),
}));
jest.mock('../../voice-call/provider-language-model', (): unknown => ({
  resolveReplyModel: (purpose: string): Promise<unknown> => {
    mockState.replyPurpose.push(purpose);
    return Promise.resolve(mockState.replyModel);
  },
  runReplyModel: (
    _choice: unknown,
    request: { scope?: unknown },
  ): Promise<unknown> => {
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
});

describe('the desktop voice agent host (CAN-8468)', () => {
  beforeEach(() => {
    mockState.dispatched = [];
    mockState.committed = [];
    mockState.outcome = 'applied';
    mockState.workspaceType = 'multi-repo';
    mockState.replyModel = { model: 'claude-haiku' };
    mockState.replyPurpose = [];
    mockState.replyScopes = [];
    mockState.modelError = null;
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

  it('gives the voice agent the chat and its earlier voice turns, and names the chat’s agent', async () => {
    const voiceHost = await host();
    await expect(voiceHost.chatContext(TARGET)).resolves.toEqual({
      agentLabel: "the chat's agent",
      messages: [
        { role: 'user', text: 'Fix the flaky test.' },
        { role: 'voice-agent', text: "I've handed that to the chat's agent." },
      ],
    });
    mockState.workspaceType = 'cowork';
    await expect(voiceHost.chatContext(TARGET)).resolves.toMatchObject({
      agentLabel: 'the Work agent',
    });
    await expect(
      voiceHost.chatContext({ ...TARGET, projectId: 'app-advisor' }),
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
    expect(mockState.replyPurpose).toEqual(['voice-mode']);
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
    await voiceHost.recordTurn(TARGET, turn);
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
        languageModel: {
          generate: (): AsyncIterable<string> => {
            throw new Error('Voice mode answers through core.');
          },
          summarize: (): Promise<string> => Promise.resolve(''),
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
        languageModel: {
          generate: (): AsyncIterable<string> => {
            throw new Error('Voice mode answers through core.');
          },
          summarize: (): Promise<string> => Promise.resolve(''),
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

describe('voice mode turns that the person cuts off (CAN-8468)', () => {
  interface Deferred {
    resolve(turn: VoiceAgentTurn): void;
  }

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
      generate: (): AsyncIterable<string> => {
        throw new Error('Voice mode answers through core.');
      },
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

async function flushAll(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}
