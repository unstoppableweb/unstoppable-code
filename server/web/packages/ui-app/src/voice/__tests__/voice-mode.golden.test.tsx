/** @jest-environment jsdom */
/**
 * Voice mode in the shared composer (CAN-8468). The voice mode button sits
 * in a composer only where the host reports `voiceFeatures` and its voice
 * flag is on, never on web. While voice mode runs in a composer, its row
 * shows the live words in light italics (or the download's progress), the
 * microphone's level, mute and Stop in place of Send; Esc ends it. A saved
 * voice turn renders as the person's bubble or the voice agent's reply with
 * the voice glyph. The Voice tab gains the voice agent's model, the
 * ask-first setting and the microphone. The model picker offers the host's
 * Small tasks models, and a saved model they no longer include shows as
 * unavailable with what to do (CAN-8635).
 */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  CanopyClient,
  VoiceFeaturesClient,
  VoiceModeComposer,
  VoiceModeSnapshot,
  VoicePreferences,
} from '@canopy/app-core/client';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  ChatVoiceTurn,
  hasEscapeEnabledOverlay,
  useOverlayEscape,
} from '@canopy/ui-shared/components';
import {
  ComposerVoiceModeButton,
  ComposerVoiceModeRow,
  useComposerVoiceMode,
} from '../VoiceModeControls';
import { VoiceSettingsSections } from '../VoiceSettingsSections';

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const CHAT: VoiceChatTarget = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};

const IDLE: VoiceModeSnapshot = {
  key: null,
  phase: 'idle',
  percent: null,
  liveText: '',
  failure: null,
  failureKey: null,
};

interface FakeVoice extends VoiceFeaturesClient {
  setEnabled(next: boolean): void;
  setSnapshot(next: VoiceModeSnapshot): void;
  readonly calls: string[];
  readonly started: VoiceModeComposer[];
  readonly attached: string[];
  readonly saved: Partial<VoicePreferences>[];
}

function fakeVoice(
  enabled: boolean,
  voiceModeAvailable = true,
  agentModel: string | null = null,
): FakeVoice {
  const enabledListeners = new Set<() => void>();
  const listeners = new Set<() => void>();
  let on = enabled;
  let snapshot = IDLE;
  const voice: FakeVoice = {
    voiceModeAvailable,
    calls: [],
    started: [],
    attached: [],
    saved: [],
    enabled: () => on,
    subscribeEnabled(listener) {
      enabledListeners.add(listener);
      return () => enabledListeners.delete(listener);
    },
    setEnabled(next) {
      on = next;
      enabledListeners.forEach((listener) => listener());
    },
    setSnapshot(next) {
      snapshot = next;
      listeners.forEach((listener) => listener());
    },
    readAloud: {
      snapshot: () => ({ key: null, state: { phase: 'idle' } }),
      subscribe: () => () => undefined,
      toggle: () => undefined,
    },
    voiceMode: {
      snapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      level: () => 0.5,
      attach(composer) {
        voice.attached.push(composer.key);
        return () => voice.calls.push(`detach:${composer.key}`);
      },
      start(composer) {
        voice.started.push(composer);
      },
      stop: () => voice.calls.push('stop'),
      setMuted: (muted) => voice.calls.push(muted ? 'mute' : 'unmute'),
      interrupt: () => voice.calls.push('interrupt'),
      onHomeTurn: () => () => undefined,
      continueInNextChat: () => undefined,
      reportHomeSend: () => undefined,
    },
    microphones: () =>
      Promise.resolve([{ id: 'mic-usb', label: 'USB microphone' }]),
    agentModels: (saved) =>
      Promise.resolve({
        groups: [
          {
            label: 'Claude',
            options: [{ id: 'claude-haiku', label: 'Claude Haiku' }],
          },
        ],
        unavailable:
          saved === 'claude-gone'
            ? { id: 'claude-gone', label: 'Claude Gone', localModel: false }
            : saved === 'ollama-gone'
              ? { id: 'ollama-gone', label: 'Llama Gone', localModel: true }
              : null,
      }),
    model: {
      status: () => new Promise(() => undefined),
      install: () => new Promise(() => undefined),
      cancel: () => new Promise(() => undefined),
      remove: () => new Promise(() => undefined),
    },
    preferences: {
      get: () =>
        Promise.resolve({
          voice: 'af_heart',
          speed: 1,
          agentModel,
          handoffAsksFirst: false,
          microphoneId: null,
        }),
      set: (patch) => {
        voice.saved.push(patch);
        return Promise.resolve();
      },
    },
  };
  return voice;
}

function clientWith(
  voiceFeatures: boolean,
  voice: VoiceFeaturesClient,
): CanopyClient {
  return {
    capabilities: voiceFeatures ? { voiceFeatures: true } : {},
    voiceFeatures: voice,
  } as unknown as CanopyClient;
}

/** A composer as the hosts mount it: the button, and the row while on. */
function Composer({ target }: { target: VoiceChatTarget }): JSX.Element {
  const voiceMode = useComposerVoiceMode(target);
  return (
    <div>
      {voiceMode?.active ? (
        <ComposerVoiceModeRow voiceMode={voiceMode} />
      ) : (
        <div data-testid="composer-toolbar">
          {voiceMode !== null ? (
            <ComposerVoiceModeButton voiceMode={voiceMode} />
          ) : null}
          <button type="button" data-testid="send">
            Send
          </button>
        </div>
      )}
    </div>
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/** A dialog that closes on Esc through the shared Escape stack. */
function Dialog({ onClose }: { onClose: () => void }): JSX.Element {
  useOverlayEscape(true, onClose);
  return <div role="dialog" aria-modal="true" />;
}

function render(client: CanopyClient, node: JSX.Element): void {
  act(() =>
    root.render(
      <CanopyClientProvider client={client}>{node}</CanopyClientProvider>,
    ),
  );
}

const byTestId = (id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`);

const KEY = JSON.stringify(['project-1', 'worktree-1', 'chat-1']);

describe('the voice mode button', () => {
  it('is hidden on a host without voice features, as on web, and follows the voice flag', () => {
    render(clientWith(false, fakeVoice(true)), <Composer target={CHAT} />);
    expect(byTestId('send')).not.toBeNull();
    expect(byTestId('voice-mode-button')).toBeNull();

    const voice = fakeVoice(false);
    render(clientWith(true, voice), <Composer target={CHAT} />);
    expect(byTestId('voice-mode-button')).toBeNull();
    act(() => voice.setEnabled(true));
    expect(byTestId('voice-mode-button')?.getAttribute('aria-label')).toBe(
      'Voice mode',
    );
    expect(voice.attached).toContain(KEY);
  });

  it('is hidden where the host offers read aloud but can’t run voice mode', () => {
    const voice = fakeVoice(true, false);
    render(clientWith(true, voice), <Composer target={CHAT} />);
    expect(byTestId('send')).not.toBeNull();
    expect(byTestId('voice-mode-button')).toBeNull();
    expect(voice.attached).toEqual([]);
  });

  it('starts voice mode in its chat', () => {
    const voice = fakeVoice(true);
    render(clientWith(true, voice), <Composer target={CHAT} />);
    act(() => byTestId('voice-mode-button')?.click());
    expect(voice.started).toEqual([{ key: KEY, target: CHAT }]);
  });
});

describe('the composer while voice mode runs', () => {
  it('shows the download in place, then the live words in light italics, with Stop instead of Send', () => {
    const voice = fakeVoice(true);
    render(clientWith(true, voice), <Composer target={CHAT} />);
    act(() =>
      voice.setSnapshot({ ...IDLE, key: KEY, phase: 'preparing', percent: 40 }),
    );
    expect(byTestId('send')).toBeNull();
    expect(byTestId('voice-mode-live-text')?.textContent).toBe(
      'Getting voice ready, 40%',
    );

    act(() =>
      voice.setSnapshot({
        ...IDLE,
        key: KEY,
        phase: 'listening',
        liveText: "Wow, that's really amazing.",
      }),
    );
    const live = byTestId('voice-mode-live-text');
    expect(live?.textContent).toBe("Wow, that's really amazing.");
    expect(live?.className).toContain('italic');
    expect(live?.className).toContain('fg-tertiary');
    expect(byTestId('voice-mode-level')).not.toBeNull();
    expect(byTestId('voice-mode-stop')?.textContent).toContain('Stop');
  });

  it('interrupts the reply, mutes, stops, and ends on Esc', () => {
    const voice = fakeVoice(true);
    render(clientWith(true, voice), <Composer target={CHAT} />);
    act(() => voice.setSnapshot({ ...IDLE, key: KEY, phase: 'speaking' }));
    act(() => byTestId('voice-mode-interrupt')?.click());
    act(() => byTestId('voice-mode-mute')?.click());
    // Words heard before muting don't linger: the row says it is muted.
    act(() =>
      voice.setSnapshot({
        ...IDLE,
        key: KEY,
        phase: 'muted',
        liveText: 'Wow, that is amazing.',
      }),
    );
    expect(byTestId('voice-mode-live-text')?.textContent).toBe('Muted');
    expect(byTestId('voice-mode-mute')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    act(() => byTestId('voice-mode-mute')?.click());
    act(() => byTestId('voice-mode-stop')?.click());
    // While voice mode runs it owns Escape on the shared stack, so a chat's
    // Esc-Esc cancel waits and a dialog opened over it takes Esc first.
    expect(hasEscapeEnabledOverlay(document)).toBe(true);
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(voice.calls).toEqual([
      'interrupt',
      'mute',
      'unmute',
      'stop',
      'stop',
    ]);
  });

  it('leaves Esc to a dialog that is open while voice mode runs', () => {
    const voice = fakeVoice(true);
    let closed = 0;
    render(
      clientWith(true, voice),
      <>
        <Dialog onClose={() => (closed += 1)} />
        <Composer target={CHAT} />
      </>,
    );
    act(() => voice.setSnapshot({ ...IDLE, key: KEY, phase: 'listening' }));
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(closed).toBe(1);
    expect(voice.calls).not.toContain('stop');
  });

  it('runs in one composer only: another chat’s composer keeps its button', () => {
    const voice = fakeVoice(true);
    render(
      clientWith(true, voice),
      <Composer target={{ ...CHAT, chatId: 'chat-2' }} />,
    );
    act(() => voice.setSnapshot({ ...IDLE, key: KEY, phase: 'listening' }));
    expect(byTestId('voice-mode-row')).toBeNull();
    expect(byTestId('voice-mode-button')).not.toBeNull();
  });

  it('says why voice mode ended early on its button', () => {
    const voice = fakeVoice(true);
    render(clientWith(true, voice), <Composer target={CHAT} />);
    act(() =>
      voice.setSnapshot({
        ...IDLE,
        failure: 'The speech engine stopped. Try again.',
        failureKey: KEY,
      }),
    );
    expect(byTestId('voice-mode-button')?.getAttribute('aria-label')).toBe(
      'Voice mode',
    );
    expect(byTestId('voice-mode-button')?.getAttribute('data-state')).toBe(
      'off',
    );
    // The button rests in the destructive tone until the next start.
    expect(byTestId('voice-mode-button')?.className).toContain(
      'fg-destructive',
    );
  });
});

describe('saved voice turns', () => {
  it('render as the person’s bubble and the voice agent’s reply with the voice glyph', () => {
    render(
      clientWith(true, fakeVoice(true)),
      <>
        <ChatVoiceTurn
          speaker="user"
          text="Hey, I just wanted to try out this voice mode."
        />
        <ChatVoiceTurn
          speaker="agent"
          text="Voice mode is all set. What would you like to try first?"
        />
      </>,
    );
    expect(byTestId('chat-voice-turn-user')?.textContent).toContain(
      'Hey, I just wanted to try out this voice mode.',
    );
    const reply = byTestId('chat-voice-turn-agent');
    expect(reply?.textContent).toContain('Voice mode is all set.');
    expect(reply?.querySelector('svg')).not.toBeNull();
    expect(reply?.querySelector('[aria-label="Voice agent"]')).not.toBeNull();
  });
});

describe('the Voice tab’s voice mode rows', () => {
  it('pick the voice agent model, ask before handing off and the microphone, saving at once', async () => {
    const voice = fakeVoice(true);
    render(clientWith(true, voice), <VoiceSettingsSections />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(byTestId('voice-agent-model-row')).not.toBeNull();
    expect(byTestId('voice-microphone-row')).not.toBeNull();
    const toggle = byTestId('voice-handoff-asks-first');
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    act(() => toggle?.click());
    expect(voice.saved).toEqual([{ handoffAsksFirst: true }]);
    expect(
      byTestId('voice-handoff-asks-first')?.getAttribute('aria-checked'),
    ).toBe('true');
  });

  it('show a saved voice agent model that can’t run as unavailable, with what to do', async () => {
    const voice = fakeVoice(true, true, 'claude-gone');
    render(clientWith(true, voice), <VoiceSettingsSections />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(byTestId('voice-agent-model')?.textContent).toContain(
      'Claude Gone (unavailable)',
    );
    const notice = byTestId('voice-agent-model-unavailable');
    expect(notice?.textContent).toContain(
      "Claude Gone isn't available on this computer right now",
    );
    expect(notice?.textContent).toContain(
      "Voice mode can't answer until you choose another model.",
    );
    act(() => byTestId('voice-agent-model-unavailable-choose-model')?.click());
    expect(byTestId('voice-agent-model')?.getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  it('say an unavailable Ollama model comes back when Ollama starts', async () => {
    const voice = fakeVoice(true, true, 'ollama-gone');
    render(clientWith(true, voice), <VoiceSettingsSections />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(byTestId('voice-agent-model-unavailable')?.textContent).toContain(
      "Voice mode can't answer until you start Ollama or choose another model.",
    );
  });

  it('show no warning for a model the host offers, or for the Small tasks model', async () => {
    render(
      clientWith(true, fakeVoice(true, true, 'claude-haiku')),
      <VoiceSettingsSections />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(byTestId('voice-agent-model')?.textContent).toContain(
      'Claude Haiku',
    );
    expect(byTestId('voice-agent-model-unavailable')).toBeNull();
  });
});
