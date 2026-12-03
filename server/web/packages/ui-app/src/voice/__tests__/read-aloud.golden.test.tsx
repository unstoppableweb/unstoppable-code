/** @jest-environment jsdom */
/**
 * Read aloud in the shared reply action row and the Voice settings sections
 * (CAN-8467). The speaker button sits right after Copy on a finished turn,
 * only where the host reports `voiceFeatures` and its voice flag is on; it
 * shows the voices' download progress in place and the same button stops.
 * The reply's Markdown is read as spoken sentences: code and tables become
 * short notes and web addresses "a link".
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  CanopyClient,
  ReadAloudSnapshot,
  VoiceFeaturesClient,
  VoicePreferences,
} from '@canopy/app-core/client';
import {
  SPOKEN_CODE_NOTE,
  SPOKEN_LINK_NOTE,
  SPOKEN_TABLE_NOTE,
  SPOKEN_TRUNCATED_NOTE,
  SPOKEN_UTTERANCE_MAX,
  SPOKEN_UTTERANCES_MAX,
  joinShortUtterances,
  toSpokenUtterances,
} from '@canopy/app-core/conversation';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import type { VoiceModelStatus } from '@canopy/protocol/canopy-core';
import { TurnTimer } from '@canopy/ui-shared/components';
import { TurnReadAloudAction } from '../TurnReadAloudAction';
import { VoiceSettingsSections } from '../VoiceSettingsSections';

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface FakeVoice extends VoiceFeaturesClient {
  setEnabled(next: boolean): void;
  setSnapshot(next: ReadAloudSnapshot): void;
  readonly toggles: [string, string][];
  readonly saved: Partial<VoicePreferences>[];
  status: VoiceModelStatus;
}

const MODEL = {
  id: 'kokoro-en-us-26_08_01',
  displayName: 'English voices',
  language: 'en-US',
  sizeBytes: 110_000_000,
  license: 'Apache-2.0 AND BSD-2-Clause AND MIT',
  voices: [
    { id: 'af_heart', label: 'Heart' },
    { id: 'am_adam', label: 'Adam' },
  ],
};

function statusOf(state: VoiceModelStatus['state']): VoiceModelStatus {
  return {
    state,
    model: MODEL,
    progress:
      state === 'downloading'
        ? { receivedBytes: 44_000_000, totalBytes: 110_000_000 }
        : null,
    failure: null,
    sourceConfigured: true,
    extraFilesStored: false,
    revision: 1,
  };
}

function fakeVoice(enabled: boolean): FakeVoice {
  const enabledListeners = new Set<() => void>();
  const listeners = new Set<() => void>();
  let on = enabled;
  let snapshot: ReadAloudSnapshot = { key: null, state: { phase: 'idle' } };
  const voice: FakeVoice = {
    voiceModeAvailable: true,
    toggles: [],
    saved: [],
    status: statusOf('notInstalled'),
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
      snapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      toggle(key, text) {
        voice.toggles.push([key, text]);
      },
    },
    model: {
      status: () => Promise.resolve(voice.status),
      install: () => Promise.resolve((voice.status = statusOf('downloading'))),
      cancel: () => Promise.resolve((voice.status = statusOf('notInstalled'))),
      remove: () => Promise.resolve((voice.status = statusOf('notInstalled'))),
    },
    voiceMode: {
      snapshot: () => ({
        key: null,
        phase: 'idle',
        percent: null,
        liveText: '',
        failure: null,
        failureKey: null,
      }),
      subscribe: () => () => undefined,
      level: () => 0,
      attach: () => () => undefined,
      start: () => undefined,
      stop: () => undefined,
      setMuted: () => undefined,
      interrupt: () => undefined,
      onHomeTurn: () => () => undefined,
      continueInNextChat: () => undefined,
      reportHomeSend: () => undefined,
    },
    microphones: () => Promise.resolve([]),
    agentModels: () => Promise.resolve({ groups: [], unavailable: null }),
    preferences: {
      get: () =>
        Promise.resolve({
          voice: 'af_heart',
          speed: 1,
          agentModel: null,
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

const REPLY = 'Here is the plan. See https://example.com/docs for more.';

function renderTurn(client: CanopyClient): void {
  act(() =>
    root.render(
      <CanopyClientProvider client={client}>
        <TurnTimer
          startedAt={1_000}
          finishedAt={5_000}
          copyText={REPLY}
          readAloud={<TurnReadAloudAction readKey="turn-1" text={REPLY} />}
        />
      </CanopyClientProvider>,
    ),
  );
}

const button = (): HTMLButtonElement | null =>
  container.querySelector('[data-testid="turn-read-aloud"]');

describe('the speaker button in the reply action row', () => {
  it('is hidden on a host without voice features, as on web', () => {
    renderTurn(clientWith(false, fakeVoice(true)));
    expect(
      container.querySelector('[data-testid="turn-copy-message"]'),
    ).not.toBeNull();
    expect(button()).toBeNull();
  });

  it('follows the voice flag, and sits right after Copy', () => {
    const voice = fakeVoice(false);
    renderTurn(clientWith(true, voice));
    expect(button()).toBeNull();
    act(() => voice.setEnabled(true));
    const actions = container.querySelector('[data-testid="turn-actions"]');
    const [first, second] = Array.from(
      actions?.querySelectorAll('[data-testid]') ?? [],
    ).filter((element) => element.tagName === 'BUTTON');
    expect(first?.getAttribute('data-testid')).toBe('turn-copy-message');
    expect(second?.getAttribute('data-testid')).toBe('turn-read-aloud');
    expect(button()?.getAttribute('aria-label')).toBe('Read aloud');
  });

  it('starts, shows the download in place, plays, and the same button stops', () => {
    const voice = fakeVoice(true);
    renderTurn(clientWith(true, voice));
    act(() => button()?.click());
    expect(voice.toggles).toEqual([['turn-1', REPLY]]);

    act(() =>
      voice.setSnapshot({
        key: 'turn-1',
        state: { phase: 'preparing', percent: 40 },
      }),
    );
    expect(button()?.getAttribute('data-phase')).toBe('preparing');
    expect(button()?.getAttribute('aria-label')).toBe('Stop reading aloud');
    expect(
      container.querySelector('[data-testid="turn-read-aloud-status"]')
        ?.textContent,
    ).toBe('Getting voice ready, 40%');

    act(() =>
      voice.setSnapshot({ key: 'turn-1', state: { phase: 'playing' } }),
    );
    expect(button()?.getAttribute('aria-label')).toBe('Stop reading aloud');
    expect(button()?.hasAttribute('aria-pressed')).toBe(false);
    act(() => button()?.click());
    expect(voice.toggles).toHaveLength(2);

    // Another reply playing leaves this one idle: one plays at a time.
    act(() =>
      voice.setSnapshot({ key: 'turn-2', state: { phase: 'playing' } }),
    );
    expect(button()?.getAttribute('data-phase')).toBe('idle');

    act(() =>
      voice.setSnapshot({
        key: 'turn-1',
        state: { phase: 'failed', message: "Couldn't get the voice ready." },
      }),
    );
    expect(
      container.querySelector('[data-testid="turn-read-aloud-status"]')
        ?.textContent,
    ).toBe("Couldn't get the voice ready.");
    expect(button()?.getAttribute('aria-label')).toBe('Read aloud');
  });
});

describe('a reply as spoken sentences', () => {
  it('reads every word of the prose, with short notes for code, tables and links', () => {
    const markdown = [
      '# Setup',
      '',
      'Run the **installer**. See [the docs](https://example.com) or https://example.com/x, e.g. the quick guide.',
      '',
      '```bash',
      'pnpm install',
      '```',
      '',
      '- First item with `code`',
      '',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      'Dr. Smith said hi! Then left.',
    ].join('\n');
    expect(toSpokenUtterances(markdown)).toEqual([
      'Setup.',
      'Run the installer.',
      `See the docs or ${SPOKEN_LINK_NOTE}, e.g. the quick guide.`,
      SPOKEN_CODE_NOTE,
      'First item with code.',
      SPOKEN_TABLE_NOTE,
      'Dr. Smith said hi!',
      'Then left.',
    ]);
  });

  it('reads nested list items and continuations, and ends code only at a bare fence', () => {
    expect(
      toSpokenUtterances(
        [
          '- Parent item',
          '    - Nested child item',
          '      continued detail',
          '',
          'Back at the margin.',
          '',
          '```md',
          'code line',
          '```js',
          'still code',
          '```',
          'After code.',
          '',
          'See [the article](https://en.wikipedia.org/wiki/Foo_(bar)) today.',
        ].join('\n'),
      ),
    ).toEqual([
      'Parent item.',
      'Nested child item.',
      'continued detail',
      'Back at the margin.',
      SPOKEN_CODE_NOTE,
      'After code.',
      'See the article today.',
    ]);
  });

  it('skips a fence indented under a list item, then keeps reading the list', () => {
    expect(
      toSpokenUtterances(
        [
          '1. Install it:',
          '',
          '    ```bash',
          '    npm install --global canopy',
          '    ```',
          '',
          '    Then open a new terminal.',
          '2. Run it.',
        ].join('\n'),
      ),
    ).toEqual([
      'Install it:',
      SPOKEN_CODE_NOTE,
      'Then open a new terminal.',
      'Run it.',
    ]);
  });

  it('breaks a long sentence without dropping a word, and caps a very long reply', () => {
    const long = `${'word, '.repeat(120)}end.`;
    const utterances = toSpokenUtterances(long);
    expect(utterances.every((u) => u.length <= SPOKEN_UTTERANCE_MAX)).toBe(
      true,
    );
    expect(utterances.join(' ').replace(/\s+/g, ' ')).toBe(
      long.replace(/\s+/g, ' ').trim(),
    );
    const huge = 'One sentence here. '.repeat(SPOKEN_UTTERANCES_MAX + 10);
    const capped = toSpokenUtterances(huge);
    expect(capped).toHaveLength(SPOKEN_UTTERANCES_MAX);
    expect(capped.at(-1)).toBe(SPOKEN_TRUNCATED_NOTE);
    expect(toSpokenUtterances('```\nonly code\n```')).toEqual([
      SPOKEN_CODE_NOTE,
    ]);
    expect(toSpokenUtterances('   ')).toEqual([]);
  });

  it('joins short sentences to a neighbor without running a line or a long sentence into the next', () => {
    expect(
      joinShortUtterances(
        toSpokenUtterances(
          [
            'Got it. I will take a look.',
            '',
            '- First item',
            '    continued detail',
            '',
            `${'word, '.repeat(60)}end. Done.`,
          ].join('\n'),
        ),
      ),
    ).toEqual([
      // "continued detail" has no full stop, so nothing runs into it.
      'Got it. I will take a look. First item. continued detail',
      // Pieces of a long sentence stay apart; its short successor joins.
      'word, '.repeat(23).trim(),
      'word, '.repeat(23).trim(),
      `${'word, '.repeat(14)}end. Done.`,
    ]);
  });

  it('reads code names, acronyms and versions as words', () => {
    expect(
      toSpokenUtterances(
        [
          'Edit `getUserId` in `src/lib/instruction-files.ts:42` (it runs in the CLI). A watcher can NOT run on Node 24.22.1 yet.',
          '',
          'Run an A/B test, e.g. the AWS one. `React` reads `===` as written.',
          '',
          'Opus 4.1 became `claude-opus-4-5`. It costs $2.50, 5.5% more.',
          '',
          '`gpt-5` and `python3.12` shipped 2025-08-07 on Node v20.11.',
        ].join('\n'),
      ),
    ).toEqual([
      'Edit get user ID in instruction files dot T S, it runs in the C L I.',
      'A watcher can NOT run on Node 24 point 22 point 1 yet.',
      'Run an ae B test, e.g. the ae W S one.',
      'React reads === as written.',
      'Opus 4 point 1 became claude opus 4 point 5.',
      'It costs 2 dollars and 50 cents, 5 point 5 percent more.',
      'G P T 5 and python 3 point 12 shipped August 7 2025 on Node version 20 point 11.',
    ]);
  });
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('the Voice settings sections', () => {
  function renderSettings(voice: FakeVoice): void {
    act(() =>
      root.render(
        <CanopyClientProvider client={clientWith(true, voice)}>
          <VoiceSettingsSections />
        </CanopyClientProvider>,
      ),
    );
  }

  it('render nothing while voice features are off', async () => {
    renderSettings(fakeVoice(false));
    await flush();
    expect(container.textContent).toBe('');
  });

  it('show the voices missing, downloading and ready, with Remove', async () => {
    const voice = fakeVoice(true);
    renderSettings(voice);
    await flush();
    const row = (): Element | null =>
      container.querySelector('[data-testid="voice-model-row"]');
    expect(row()?.textContent).toContain('Not downloaded');
    act(() =>
      (
        container.querySelector(
          '[data-testid="voice-model-download"]',
        ) as HTMLButtonElement
      ).click(),
    );
    await flush();
    expect(row()?.textContent).toContain('Downloading');
    expect(
      container.querySelector('[data-testid="voice-model-progress"]'),
    ).not.toBeNull();

    voice.status = statusOf('installed');
    act(() => root.unmount());
    root = createRoot(container);
    renderSettings(voice);
    await flush();
    expect(row()?.textContent).toContain('Downloaded');
    act(() =>
      (
        container.querySelector(
          '[data-testid="voice-model-remove"]',
        ) as HTMLButtonElement
      ).click(),
    );
    await flush();
    expect(row()?.textContent).toContain('Not downloaded');
  });

  it('save the speaking speed at once and preview the chosen voice', async () => {
    const voice = fakeVoice(true);
    renderSettings(voice);
    await flush();
    act(() =>
      (
        container.querySelector(
          '[data-testid="voice-speed-1.5"]',
        ) as HTMLButtonElement
      ).click(),
    );
    expect(voice.saved).toEqual([{ speed: 1.5 }]);
    act(() =>
      (
        container.querySelector(
          '[data-testid="voice-preview"]',
        ) as HTMLButtonElement
      ).click(),
    );
    await flush();
    expect(voice.toggles).toHaveLength(1);
    expect(voice.toggles[0]?.[0]).toBe('voice-settings-preview');
  });

  it('preview waits for the voice to save, and a failed save says so instead of playing the old voice', async () => {
    const voice = fakeVoice(true);
    voice.status = statusOf('installed');
    // A store that keeps what a save wrote once that save succeeds.
    let stored = await voice.preferences.get();
    voice.preferences.get = (): Promise<VoicePreferences> =>
      Promise.resolve(stored);
    const pending: {
      resolve: () => void;
      reject: (error: Error) => void;
    }[] = [];
    voice.preferences.set = (patch): Promise<void> => {
      voice.saved.push(patch);
      return new Promise<void>((resolve, reject) =>
        pending.push({
          resolve: () => {
            stored = { ...stored, ...patch };
            resolve();
          },
          reject,
        }),
      );
    };
    renderSettings(voice);
    await flush();
    const preview = (): HTMLButtonElement =>
      container.querySelector(
        '[data-testid="voice-preview"]',
      ) as HTMLButtonElement;
    const pick = (speed: string): void =>
      act(() =>
        (
          container.querySelector(
            `[data-testid="voice-speed-${speed}"]`,
          ) as HTMLButtonElement
        ).click(),
      );

    pick('1.5');
    act(() => preview().click());
    await flush();
    // Main reads the voice when a session starts: nothing plays until the
    // change is saved.
    expect(voice.toggles).toHaveLength(0);
    act(() => pending[0]?.resolve());
    await flush();
    expect(voice.toggles).toHaveLength(1);

    pick('2');
    act(() => preview().click());
    act(() => pending[1]?.reject(new Error('disk full')));
    await flush();
    expect(voice.toggles).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="voice-save-error"]')?.textContent,
    ).toBe("Couldn't save that change. Choose it again.");
    // The control goes back to what is saved, not the change that failed.
    const selected = (speed: string): boolean => {
      const option = container.querySelector(
        `[data-testid="voice-speed-${speed}"]`,
      );
      return (
        (option?.getAttribute('aria-checked') ??
          option?.getAttribute('aria-pressed')) === 'true'
      );
    };
    expect(selected('2')).toBe(false);
    expect(selected('1.5')).toBe(true);

    // The next change that saves clears the message.
    pick('1');
    act(() => pending[2]?.resolve());
    await flush();
    expect(
      container.querySelector('[data-testid="voice-save-error"]'),
    ).toBeNull();
  });
});
