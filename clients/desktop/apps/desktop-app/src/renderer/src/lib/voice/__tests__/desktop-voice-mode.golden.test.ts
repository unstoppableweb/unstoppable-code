/**
 * Desktop voice mode (CAN-8468) in the window: starting downloads the
 * recognition model and the voices when missing with progress in the
 * composer, then starts main's call for the composer's chat; the live words
 * show until a turn finishes; one session runs at a time; leaving the chat
 * (its composer gone for good) or Stop ends it, stops the call and closes
 * the microphone; and Home's first turn hands the session to the chat it
 * opens.
 */
import type {
  VoiceCallCapabilities,
  VoiceCallEvent,
} from '@canopy/protocol/remote-control';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import type { VoiceModeComposer } from '@canopy/app-core/client';
import type { VoiceCallApi } from '@canopy/desktop-shared/types';
import type { DisplayMessage } from '@canopy/desktop-shared/types/message-display';
import { collapsedTurnMessages } from '../../../components/chat/collapsed-turn-messages';
import { createDesktopVoiceMode } from '../desktop-voice-mode';

const CHAT_A: VoiceChatTarget = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-a',
};
const CHAT_B: VoiceChatTarget = { ...CHAT_A, chatId: 'chat-b' };
const keyOf = (target: VoiceChatTarget | null): string =>
  target === null ? 'home' : target.chatId;

type ModelState =
  | 'notInstalled'
  | 'downloading'
  | 'installed'
  | 'failed'
  | 'unsupported';

interface ModelFake {
  state: ModelState;
  received: number;
  installs: number;
  readonly sizeBytes: number;
}

interface ModelStatusFake {
  readonly state: ModelState;
  readonly model: { sizeBytes: number } | null;
  readonly progress: { receivedBytes: number; totalBytes: number } | null;
  readonly failure: { message: string } | null;
}

interface ModelApiFake {
  status(): Promise<ModelStatusFake>;
  install(): Promise<ModelStatusFake>;
  cancel(): Promise<never>;
  remove(): Promise<never>;
}

interface Harness {
  readonly voiceMode: ReturnType<typeof createDesktopVoiceMode>;
  readonly calls: {
    op: string;
    callId?: string;
    target?: unknown;
    outcome?: string;
  }[];
  readonly media: { disposed: boolean }[];
  readonly recognition: ModelFake;
  readonly voices: ModelFake;
  readonly capabilities: VoiceCallCapabilities;
  emit(event: VoiceCallEvent): void;
  tick(): Promise<void>;
  /** With `holdStart`: lets the pending `start` return its call. */
  releaseStart(): void;
}

function modelApi(model: ModelFake): ModelApiFake {
  const status = (): ModelStatusFake => ({
    state: model.state,
    model:
      model.state === 'unsupported' ? null : { sizeBytes: model.sizeBytes },
    progress:
      model.state === 'downloading'
        ? { receivedBytes: model.received, totalBytes: model.sizeBytes }
        : null,
    failure: model.state === 'failed' ? { message: 'Network lost.' } : null,
  });
  const unused = (): Promise<never> => Promise.reject(new Error('unused'));
  return {
    status: (): Promise<ModelStatusFake> => Promise.resolve(status()),
    install: (): Promise<ModelStatusFake> => {
      model.installs += 1;
      model.state = 'downloading';
      return Promise.resolve(status());
    },
    cancel: unused,
    remove: unused,
  };
}

function harness(
  options: {
    recognition?: ModelState;
    voices?: ModelState;
    /** `start` waits for `releaseStart`. */
    holdStart?: boolean;
  } = {},
): Harness {
  let releaseStart = (): void => undefined;
  const recognition: ModelFake = {
    state: options.recognition ?? 'installed',
    received: 0,
    installs: 0,
    sizeBytes: 300,
  };
  const voices: ModelFake = {
    state: options.voices ?? 'installed',
    received: 0,
    installs: 0,
    sizeBytes: 100,
  };
  const calls: {
    op: string;
    callId?: string;
    target?: unknown;
    outcome?: string;
  }[] = [];
  let listener: ((event: VoiceCallEvent) => void) | null = null;
  let nextCall = 0;
  const media: { disposed: boolean }[] = [];
  const timers: { callback: () => void; ms: number }[] = [];
  const capabilities: VoiceCallCapabilities = {
    version: 2,
    available: true,
    iceServers: [],
    relayOnly: false,
  };
  const api: VoiceCallApi = {
    capabilities: () => Promise.resolve(capabilities),
    start: (target) => {
      nextCall += 1;
      const callId = `call-${String(nextCall).padStart(12, '0')}`;
      calls.push({ op: 'start', callId, target });
      if (!options.holdStart) return Promise.resolve({ callId });
      return new Promise((resolve) => {
        releaseStart = (): void => resolve({ callId });
      });
    },
    retarget: (callId, target) => {
      calls.push({ op: 'retarget', callId, target });
      return Promise.resolve();
    },
    stop: (callId) => {
      calls.push({ op: 'stop', callId });
      return Promise.resolve();
    },
    control: (callId, action) => {
      calls.push({ op: action, callId });
      return Promise.resolve();
    },
    answerHandoff: () => Promise.resolve(),
    reportHomeSend: (callId, outcome) => {
      calls.push({ op: 'home-send', callId, outcome });
      return Promise.resolve();
    },
    onEvent: (callback) => {
      listener = callback;
      return () => {
        listener = null;
      };
    },
    onMediaCommand: () => () => undefined,
    reportMedia: () => undefined,
  };
  const voiceMode = createDesktopVoiceMode({
    api,
    models: {
      speechModel: modelApi(recognition),
      voiceModel: modelApi(voices),
    },
    microphoneId: () => Promise.resolve(null),
    createMedia: (): { dispose(): void } => {
      const opened = { disposed: false };
      media.push(opened);
      return {
        dispose: (): void => {
          opened.disposed = true;
        },
      };
    },
    timers: {
      setTimeout: (callback, ms): ReturnType<typeof setTimeout> => {
        timers.push({ callback, ms });
        return setTimeout(() => undefined, 0);
      },
      clearTimeout: () => undefined,
    },
  });
  return {
    voiceMode,
    calls,
    media,
    recognition,
    voices,
    capabilities,
    emit(event: VoiceCallEvent): void {
      listener?.(event);
    },
    releaseStart: (): void => releaseStart(),
    /** Runs every pending timer once (a download poll, a detach grace). */
    async tick(): Promise<void> {
      const due = timers.splice(0);
      for (const timer of due) timer.callback();
      await flush();
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function composer(target: VoiceChatTarget | null): VoiceModeComposer {
  return { key: keyOf(target), target };
}

describe('desktop voice mode (CAN-8468)', () => {
  it('downloads what is missing with one progress across both models, then starts voice mode in its chat', async () => {
    const h = harness({ recognition: 'notInstalled', voices: 'notInstalled' });
    h.voiceMode.start(composer(CHAT_A));
    expect(h.voiceMode.snapshot()).toMatchObject({
      key: 'chat-a',
      phase: 'preparing',
    });
    await flush();
    expect(h.recognition.installs).toBe(1);

    // One percent covers both downloads: 120 of the 400 bytes.
    h.recognition.received = 120;
    await h.tick();
    expect(h.voiceMode.snapshot()).toMatchObject({
      phase: 'preparing',
      percent: 30,
    });
    h.recognition.state = 'installed';
    await h.tick();
    // The voices follow and carry on from there instead of starting over.
    expect(h.voices.installs).toBe(1);
    h.voices.received = 60;
    await h.tick();
    expect(h.voiceMode.snapshot()).toMatchObject({
      phase: 'preparing',
      percent: 90,
    });
    // Then the call starts in this composer's chat.
    h.voices.state = 'installed';
    await h.tick();
    expect(h.calls).toEqual([
      { op: 'start', callId: 'call-000000000001', target: CHAT_A },
    ]);
    expect(h.voiceMode.snapshot().phase).toBe('starting');
  });

  it('shows the live words until the turn finishes, follows the call state, and ends with the microphone closed', async () => {
    const h = harness();
    h.voiceMode.start(composer(CHAT_A));
    await flush();
    const callId = 'call-000000000001';
    h.emit({ kind: 'state', callId, state: 'listening' });
    h.emit({
      kind: 'caption',
      callId,
      role: 'user',
      text: 'Wow, that is',
      final: false,
    });
    expect(h.voiceMode.snapshot()).toMatchObject({
      phase: 'listening',
      liveText: 'Wow, that is',
    });
    // A finished turn leaves the composer; core saves it in the chat.
    h.emit({
      kind: 'caption',
      callId,
      role: 'user',
      text: 'Wow, that is amazing.',
      final: true,
    });
    expect(h.voiceMode.snapshot().liveText).toBe('');
    h.emit({ kind: 'state', callId, state: 'speaking' });
    h.voiceMode.interrupt();
    h.voiceMode.setMuted(true);
    expect(h.calls.slice(1)).toEqual([
      { op: 'stop-speaking', callId },
      { op: 'mute', callId },
    ]);

    h.voiceMode.stop();
    expect(h.calls.at(-1)).toEqual({ op: 'stop', callId });
    expect(h.media.every((opened) => opened.disposed)).toBe(true);
    expect(h.voiceMode.snapshot()).toMatchObject({ key: null, phase: 'idle' });
  });

  it('runs one session at a time: starting in another chat ends the first', async () => {
    const h = harness();
    h.voiceMode.start(composer(CHAT_A));
    await flush();
    h.voiceMode.start(composer(CHAT_B));
    await flush();
    expect(h.calls).toEqual([
      { op: 'start', callId: 'call-000000000001', target: CHAT_A },
      { op: 'stop', callId: 'call-000000000001' },
      { op: 'start', callId: 'call-000000000002', target: CHAT_B },
    ]);
    expect(h.voiceMode.snapshot().key).toBe('chat-b');
  });

  it('ends when its chat’s composer goes away for good, but survives a remount', async () => {
    const h = harness();
    const detachFirst = h.voiceMode.attach(composer(CHAT_A));
    h.voiceMode.start(composer(CHAT_A));
    await flush();

    // A remount: the composer shows again within the grace period.
    detachFirst();
    const detachSecond = h.voiceMode.attach(composer(CHAT_A));
    await h.tick();
    expect(h.voiceMode.snapshot().key).toBe('chat-a');

    // Leaving the chat.
    detachSecond();
    await h.tick();
    expect(h.voiceMode.snapshot().key).toBeNull();
    expect(h.calls.at(-1)).toEqual({ op: 'stop', callId: 'call-000000000001' });
  });

  it('explains an early end in its composer, and a refused start', async () => {
    const h = harness();
    h.voiceMode.start(composer(CHAT_A));
    await flush();
    h.emit({
      kind: 'state',
      callId: 'call-000000000001',
      state: 'ended',
      reason: 'microphone_denied',
    });
    expect(h.voiceMode.snapshot()).toMatchObject({
      key: null,
      failureKey: 'chat-a',
      failure:
        'Microphone access is off for this app. Turn it on in System Settings, then try again.',
    });

    const failed = harness({ voices: 'notInstalled' });
    failed.voiceMode.start(composer(CHAT_B));
    await flush();
    failed.voices.state = 'failed';
    await failed.tick();
    expect(failed.voiceMode.snapshot()).toMatchObject({
      key: null,
      failureKey: 'chat-b',
      failure: "Couldn't get voice ready. Network lost.",
    });
    expect(failed.calls).toEqual([]);
  });

  it('hands Home’s first turn to Home, then carries on in the chat it opens', async () => {
    const h = harness();
    const turns: string[] = [];
    h.voiceMode.onHomeTurn((text) => {
      turns.push(text);
      h.voiceMode.continueInNextChat();
    });
    const detachHome = h.voiceMode.attach(composer(null));
    h.voiceMode.start(composer(null));
    await flush();
    expect(h.calls[0]).toMatchObject({ op: 'start', target: null });
    const callId = 'call-000000000001';
    h.emit({
      kind: 'caption',
      callId,
      role: 'user',
      text: 'Start a todo app.',
      final: true,
    });
    // A second turn before the chat opens is not sent again.
    h.emit({
      kind: 'caption',
      callId,
      role: 'user',
      text: 'With dark mode.',
      final: true,
    });
    expect(turns).toEqual(['Start a todo app.']);

    // Home goes away; the new chat's composer takes the session over.
    detachHome();
    h.voiceMode.attach(composer(CHAT_A));
    await flush();
    expect(h.calls.at(-1)).toEqual({ op: 'retarget', callId, target: CHAT_A });
    expect(h.voiceMode.snapshot().key).toBe('chat-a');
    await h.tick();
    expect(h.voiceMode.snapshot().key).toBe('chat-a');
  });

  it('moves the call to Home’s new chat even when it opened while the call was starting', async () => {
    const h = harness({ holdStart: true });
    h.voiceMode.attach(composer(null));
    h.voiceMode.start(composer(null));
    await flush();
    expect(h.calls).toEqual([
      { op: 'start', callId: 'call-000000000001', target: null },
    ]);
    // Home's first turn opened a chat before `start` returned its call.
    h.voiceMode.continueInNextChat();
    h.voiceMode.attach(composer(CHAT_A));
    h.releaseStart();
    await flush();
    expect(h.calls).toContainEqual({
      op: 'retarget',
      callId: 'call-000000000001',
      target: CHAT_A,
    });
    expect(h.voiceMode.snapshot().key).toBe('chat-a');
  });

  it('hears Home again when Home’s send opens no chat', async () => {
    const h = harness();
    const turns: string[] = [];
    h.voiceMode.onHomeTurn((text) => {
      turns.push(text);
      h.voiceMode.continueInNextChat();
    });
    h.voiceMode.attach(composer(null));
    h.voiceMode.start(composer(null));
    await flush();
    const callId = 'call-000000000001';
    const say = (text: string): void =>
      h.emit({ kind: 'caption', callId, role: 'user', text, final: true });

    say('Start a todo app.');
    // The send failed: no chat opens, and Home stays where it is.
    await h.tick();
    say('Start a todo app, please.');
    expect(turns).toEqual(['Start a todo app.', 'Start a todo app, please.']);
    expect(h.voiceMode.snapshot().key).toBe('home');
  });

  it('hears Home again at once when Home’s send is blocked, and tells the call how each send went (CAN-8638)', async () => {
    const h = harness();
    const turns: string[] = [];
    h.voiceMode.onHomeTurn((text) => {
      turns.push(text);
      h.voiceMode.continueInNextChat();
      // Home refused the first send (no project chosen, say).
      h.voiceMode.reportHomeSend(turns.length === 1 ? 'blocked' : 'started');
    });
    h.voiceMode.attach(composer(null));
    h.voiceMode.start(composer(null));
    await flush();
    const callId = 'call-000000000001';
    const say = (text: string): void =>
      h.emit({ kind: 'caption', callId, role: 'user', text, final: true });

    say('Start a todo app.');
    // No wait for a chat that won't open: the next turn is Home's first.
    say('Start a todo app, please.');
    expect(turns).toEqual(['Start a todo app.', 'Start a todo app, please.']);
    expect(h.calls.filter((call) => call.op === 'home-send')).toEqual([
      { op: 'home-send', callId, outcome: 'blocked' },
      { op: 'home-send', callId, outcome: 'started' },
    ]);
    // A send that started waits for its chat: later turns aren't sent again.
    say('With dark mode.');
    expect(turns).toHaveLength(2);
  });
});

describe('voice turns in a finished turn (CAN-8468)', () => {
  it('stay visible when the turn folds under its work header', () => {
    const work: DisplayMessage = {
      id: 'tool',
      role: 'assistant',
      timestamp: 1,
      blocks: [{ type: 'text', text: 'Looking at the settings files.' }],
    };
    const reply: DisplayMessage = {
      id: 'reply',
      role: 'assistant',
      timestamp: 2,
      blocks: [{ type: 'text', text: 'Renamed config.json to settings.json.' }],
    };
    const voiceTurn = (
      id: string,
      speaker: 'user' | 'agent',
      text: string,
    ): DisplayMessage => ({
      id,
      role: 'system',
      timestamp: 3,
      blocks: [
        {
          type: 'voice_turn',
          speaker,
          text,
          timestamp: 3,
          sessionId: 'session-aaaaaaaaaaaaaaaa',
        },
      ],
    });
    const heard = voiceTurn('voice-1', 'user', 'What did it just do?');
    const answered = voiceTurn(
      'voice-2',
      'agent',
      'It renamed the settings file.',
    );

    const shown = collapsedTurnMessages(
      [work, reply, heard, answered],
      [reply],
      new Set(),
    );

    expect(shown.map((message) => message.id)).toEqual([
      'reply',
      'voice-1',
      'voice-2',
    ]);
  });
});
