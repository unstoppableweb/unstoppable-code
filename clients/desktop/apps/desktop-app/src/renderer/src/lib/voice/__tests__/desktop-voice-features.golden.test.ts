/**
 * Desktop's `client.voiceFeatures` read aloud (CAN-8467): a reply's
 * Markdown goes to main as spoken sentences under a new session, main's
 * events drive the button (the download's percent, playing), the window's
 * last played sentence ends the session, and the same reply's button stops
 * it. Events for another session change nothing. The voice agent model
 * picker (CAN-8635) offers the Small tasks model picker's models and names
 * a saved model they no longer include.
 */
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  initClaudeModels,
  initCodexModels,
  initOllamaModels,
  type VoiceApi,
} from '@canopy/desktop-shared/types';
import type { ReadAloudEvent } from '@canopy/desktop-shared/voice-call/read-aloud';
import { createDesktopVoiceFeatures } from '../desktop-voice-features';

function harness(): {
  readonly voice: ReturnType<typeof createDesktopVoiceFeatures>;
  readonly calls: {
    op: string;
    sessionId: string;
    sentences?: readonly string[];
  }[];
  readonly players: {
    sessionId: string;
    lastId: string;
    played: () => void;
    closed: boolean;
  }[];
  emit(event: ReadAloudEvent): void;
  readonly saved: Partial<PreferencesData>[];
} {
  const calls: {
    op: string;
    sessionId: string;
    sentences?: readonly string[];
  }[] = [];
  const players: {
    sessionId: string;
    lastId: string;
    played: () => void;
    closed: boolean;
  }[] = [];
  const saved: Partial<PreferencesData>[] = [];
  let listener: ((event: ReadAloudEvent) => void) | null = null;
  let next = 0;
  const api = {
    readAloud: {
      start: ({ sessionId, sentences }): Promise<void> => {
        calls.push({ op: 'start', sessionId, sentences });
        return Promise.resolve();
      },
      stop: (sessionId): Promise<void> => {
        calls.push({ op: 'stop', sessionId });
        return Promise.resolve();
      },
      played: (sessionId): Promise<void> => {
        calls.push({ op: 'played', sessionId });
        return Promise.resolve();
      },
      onEvent: (callback): (() => void) => {
        listener = callback;
        return (): void => {
          listener = null;
        };
      },
    },
    voiceModel: {
      status: (): Promise<never> => Promise.reject(new Error('unused')),
      install: (): Promise<never> => Promise.reject(new Error('unused')),
      cancel: (): Promise<never> => Promise.reject(new Error('unused')),
      remove: (): Promise<never> => Promise.reject(new Error('unused')),
    },
    speechModel: {
      status: (): Promise<never> => Promise.reject(new Error('unused')),
      install: (): Promise<never> => Promise.reject(new Error('unused')),
      cancel: (): Promise<never> => Promise.reject(new Error('unused')),
      remove: (): Promise<never> => Promise.reject(new Error('unused')),
    },
  } satisfies Pick<VoiceApi, 'readAloud' | 'voiceModel' | 'speechModel'>;
  const unused = (): Promise<never> => Promise.reject(new Error('unused'));
  const voice = createDesktopVoiceFeatures({
    api,
    voiceModeAvailable: true,
    voiceCall: {
      capabilities: unused,
      start: unused,
      retarget: unused,
      reportHomeSend: unused,
      stop: unused,
      control: unused,
      answerHandoff: unused,
      onEvent: (): (() => void) => (): void => undefined,
      onMediaCommand: (): (() => void) => (): void => undefined,
      reportMedia: (): void => undefined,
    },
    enabled: (): boolean => true,
    subscribeEnabled: (): (() => void) => (): void => undefined,
    loadPreferences: (): Promise<PreferencesData> =>
      Promise.resolve({ voiceReadAloudVoice: 'am_adam' } as PreferencesData),
    savePreferences: (patch): Promise<void> => {
      saved.push(patch);
      return Promise.resolve();
    },
    newSessionId: (): string => `session-${(next += 1)}-abcdef`,
    createPlayer: (
      sessionId,
      lastId,
      onPlayed,
    ): { sessionId: string; close: () => void } => {
      const player = { sessionId, lastId, played: onPlayed, closed: false };
      players.push(player);
      return {
        sessionId,
        close: (): void => {
          player.closed = true;
        },
      };
    },
  });
  return {
    voice,
    calls,
    players,
    saved,
    emit: (event) => listener?.(event),
  };
}

describe('desktop read aloud', () => {
  it('sends the spoken utterances, shows progress, and ends when the last one played', () => {
    const h = harness();
    h.voice.readAloud.toggle(
      'turn-1',
      'Hello there.\n\n```js\nx()\n```\n\nBye.',
    );
    expect(h.calls).toEqual([
      {
        op: 'start',
        sessionId: 'session-1-abcdef',
        // Short sentences are read as one utterance.
        sentences: ['Hello there. Code skipped. Bye.'],
      },
    ]);
    expect(h.players[0]?.lastId).toBe('session-1-abcdef-0');
    expect(h.voice.readAloud.snapshot()).toEqual({
      key: 'turn-1',
      state: { phase: 'loading' },
    });
    h.emit({
      type: 'state',
      sessionId: 'session-1-abcdef',
      state: 'preparing',
      progress: { receivedBytes: 40, totalBytes: 100 },
    });
    expect(h.voice.readAloud.snapshot().state).toEqual({
      phase: 'preparing',
      percent: 40,
    });
    // Another session's event changes nothing.
    h.emit({ type: 'state', sessionId: 'other-session', state: 'stopped' });
    h.emit({ type: 'state', sessionId: 'session-1-abcdef', state: 'playing' });
    expect(h.voice.readAloud.snapshot().state).toEqual({ phase: 'playing' });

    h.players[0]?.played();
    expect(h.calls.at(-1)).toEqual({
      op: 'played',
      sessionId: 'session-1-abcdef',
    });
    expect(h.voice.readAloud.snapshot()).toEqual({
      key: null,
      state: { phase: 'idle' },
    });
    expect(h.players[0]?.closed).toBe(true);

    // Main can report a reply finished too; it ends the same way.
    h.voice.readAloud.toggle('turn-2', 'Second reply.');
    h.emit({ type: 'state', sessionId: 'session-2-abcdef', state: 'playing' });
    h.emit({ type: 'state', sessionId: 'session-2-abcdef', state: 'finished' });
    expect(h.voice.readAloud.snapshot()).toEqual({
      key: null,
      state: { phase: 'idle' },
    });
    expect(h.players[1]?.closed).toBe(true);
  });

  it('the same reply stops it; another reply replaces it; a failure says why', () => {
    const h = harness();
    h.voice.readAloud.toggle('turn-1', 'One.');
    h.voice.readAloud.toggle('turn-1', 'One.');
    expect(h.calls.map((call) => call.op)).toEqual(['start', 'stop']);
    expect(h.voice.readAloud.snapshot().key).toBeNull();

    h.voice.readAloud.toggle('turn-1', 'One.');
    h.voice.readAloud.toggle('turn-2', 'Two.');
    expect(h.calls.map((call) => call.op)).toEqual([
      'start',
      'stop',
      'start',
      'stop',
      'start',
    ]);
    expect(h.voice.readAloud.snapshot().key).toBe('turn-2');

    h.emit({
      type: 'state',
      sessionId: 'session-3-abcdef',
      state: 'failed',
      reason: 'download_failed',
      message: 'Check the network connection and try again.',
    });
    expect(h.voice.readAloud.snapshot()).toEqual({
      key: 'turn-2',
      state: {
        phase: 'failed',
        message:
          "Couldn't get the voice ready. Check the network connection and try again.",
      },
    });
    // A failed reply's button starts again.
    h.voice.readAloud.toggle('turn-2', 'Two.');
    expect(h.calls.at(-1)?.op).toBe('start');
  });

  it('reads and saves the voice and speed as preferences', async () => {
    const h = harness();
    await expect(h.voice.preferences.get()).resolves.toEqual({
      voice: 'am_adam',
      speed: 1,
      agentModel: null,
      handoffAsksFirst: false,
      microphoneId: null,
    });
    await h.voice.preferences.set({ speed: 1.25 });
    await h.voice.preferences.set({ voice: 'af_bella' });
    expect(h.saved).toEqual([
      { voiceSpeakingSpeed: 1.25 },
      { voiceReadAloudVoice: 'af_bella' },
    ]);
  });
});

describe('the voice agent model choices (CAN-8635)', () => {
  it('offer the Small tasks picker’s models, and name a saved model they no longer include', async () => {
    initClaudeModels([
      { id: 'claude-voice-test', label: 'Claude Voice Test' },
      // Hidden from every picker.
      { id: 'claude-hidden-test', label: 'Hidden Test', selectable: false },
    ]);
    initCodexModels([{ id: 'codex-voice-test', label: 'Codex Voice Test' }]);
    initOllamaModels([
      {
        id: 'ollama-voice-test',
        rawModelId: 'voice-test',
        label: 'Ollama Voice Test',
        show: { capabilities: ['completion', 'tools'] },
      },
    ]);
    const h = harness();

    await expect(h.voice.agentModels(null)).resolves.toEqual({
      groups: [
        {
          label: 'Claude',
          options: [{ id: 'claude-voice-test', label: 'Claude Voice Test' }],
        },
        {
          label: 'Codex',
          options: [{ id: 'codex-voice-test', label: 'Codex Voice Test' }],
        },
        {
          label: 'Ollama',
          options: [{ id: 'ollama-voice-test', label: 'Ollama Voice Test' }],
        },
      ],
      unavailable: null,
    });
    expect((await h.voice.agentModels('codex-voice-test')).unavailable).toBe(
      null,
    );
    // A hidden model, and an Ollama model that isn't installed any more.
    const hidden = (await h.voice.agentModels('claude-hidden-test'))
      .unavailable;
    expect([hidden?.id, hidden?.localModel]).toEqual([
      'claude-hidden-test',
      false,
    ]);
    const gone = (await h.voice.agentModels('ollama-gone-test')).unavailable;
    expect([gone?.id, gone?.localModel]).toEqual(['ollama-gone-test', true]);
  });
});
