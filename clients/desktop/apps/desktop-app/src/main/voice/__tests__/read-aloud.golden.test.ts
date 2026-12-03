import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import {
  createCoreVoiceHandlers,
  type CoreVoiceHandlers,
  type VoiceModelManifestEntry,
} from '@canopy/core-runtime/voice';
import {
  VOICE_INSTRUCTION_DEFINITIONS,
  VOICE_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type VoiceModelStatus,
} from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { ReadAloudEvent } from '@canopy/desktop-shared/voice-call/read-aloud';
import type {
  SpeechWorkerCommand,
  SpeechWorkerEvent,
} from '../../voice-call/speech-protocol';
import type { SpeechWorker } from '../../voice-call/speech-host';
import type { TtsModelFiles } from '../../voice-call/config';
import {
  PRONUNCIATION_DICTIONARY,
  withCarefulReadings,
} from '../../voice-call/pronunciation-dictionary';
import type * as SpeechModelHost from '../speech-model-host';

type SpeechModelHostModule = typeof SpeechModelHost;

/*
 * Read aloud (CAN-8467): a window's voice:read-aloud session through the
 * real read aloud service and the real core.voice handlers over the real
 * speech model store, downloading the voices from a local HTTP server on
 * first use. The speech engine is a recording fake: what reaches it (the
 * voice, the speed, the paced output port and every sentence) is the
 * contract with the utility process.
 */

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const mockHandlers = new Map<string, Handler>();
const mockState = {
  enabled: true,
  bridgeSenders: new Set<number>(),
  modelsDir: '',
  entry: null as VoiceModelManifestEntry | null,
  workers: [] as FakeWorker[],
  flagListeners: [] as (() => void)[],
  flagUnsubscribed: 0,
  quitHooks: [] as (() => void)[],
};

interface FakeWorker extends SpeechWorker {
  readonly files: TtsModelFiles;
  readonly commands: SpeechWorkerCommand[];
  readonly transferred: SpeechWorkerCommand[];
  killed: boolean;
  /** The utility process reports `event`. */
  emit(event: SpeechWorkerEvent): void;
  /** The utility process exits. */
  exit(): void;
}

class FakePort {
  closed = false;
  close(): void {
    this.closed = true;
  }
}

/** A speech engine that records what reaches it. */
function mockWorker(files: TtsModelFiles): FakeWorker {
  const listeners: ((event: SpeechWorkerEvent) => void)[] = [];
  const exitListeners: (() => void)[] = [];
  return {
    files,
    commands: [],
    transferred: [],
    killed: false,
    post(command): void {
      this.commands.push(command);
    },
    transfer(command): void {
      this.transferred.push(command);
    },
    onEvent: (listener): void => {
      listeners.push(listener);
    },
    onExit: (listener): void => {
      exitListeners.push(listener);
    },
    kill(): void {
      this.killed = true;
    },
    emit: (event): void => listeners.forEach((listener) => listener(event)),
    exit: (): void => exitListeners.forEach((listener) => listener()),
  };
}

jest.mock('electron', () => ({
  app: {
    isPackaged: false,
    once: (event: string, listener: () => void): void => {
      if (event === 'will-quit') mockState.quitHooks.push(listener);
    },
  },
  MessageChannelMain: class {
    port1 = new FakePort();
    port2 = new FakePort();
  },
}));
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    mockHandlers.set(channel, handler);
  },
}));
jest.mock('../../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<{
    voiceReadAloudVoice: string;
    voiceSpeakingSpeed: number;
  }> =>
    Promise.resolve({
      voiceReadAloudVoice: 'am_adam',
      voiceSpeakingSpeed: 1.25,
    }),
}));
jest.mock('../../canopy-runtime/desktop-runtime-identity', () => ({
  LOCAL_DESKTOP_AUTHORITY_ID: 'local-desktop',
}));
jest.mock('../../remote-control/host/bridge-window', () => ({
  isRemoteBridgeSender: (sender: { id: number }): boolean =>
    mockState.bridgeSenders.has(sender.id),
}));
jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): {
    onSnapshotChanged: (listener: () => void) => () => void;
  } => ({
    onSnapshotChanged: (listener: () => void): (() => void) => {
      mockState.flagListeners.push(listener);
      return (): void => {
        mockState.flagUnsubscribed += 1;
      };
    },
  }),
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessInfo: (): void => undefined,
}));
jest.mock('../voice-features', () => ({
  voiceFeaturesEnabled: (): boolean => mockState.enabled,
}));
jest.mock('../speech-model-source', () => ({
  resolveInstalledVoiceModel: async (): Promise<string | null> => {
    const { createDesktopDictationHost } =
      jest.requireActual<SpeechModelHostModule>('../speech-model-host');
    const entry = mockState.entry;
    if (!entry) return null;
    const host = createDesktopDictationHost({
      supported: () => mockState.enabled,
      modelsDir: mockState.modelsDir,
      baseUrl: null,
      fetch: (url, init) => fetch(url, init),
    });
    return (await host.isInstalled(entry))
      ? join(mockState.modelsDir, entry.id)
      : null;
  },
}));
jest.mock('../../voice-call/speech-host', () => ({
  startSynthesisWorker: (files: TtsModelFiles): Promise<SpeechWorker> => {
    const worker = mockWorker(files);
    mockState.workers.push(worker);
    return Promise.resolve(worker);
  },
}));

import { createDesktopDictationHost } from '../speech-model-host';
import { registerReadAloudHandlers } from '../../ipc/voice-read-aloud';
import { ReadAloudService } from '../read-aloud-service';

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};

function bytes(seed: string, size: number): Buffer {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1)
    out[i] = (seed.charCodeAt(i % seed.length) + i) & 0xff;
  return out;
}

/** A window: records what main sends it. */
function sender(id: number): {
  readonly sender: unknown;
  readonly events: ReadAloudEvent[];
  readonly ports: unknown[];
} {
  const events: ReadAloudEvent[] = [];
  const ports: unknown[] = [];
  return {
    events,
    ports,
    sender: {
      id,
      isDestroyed: () => false,
      send: (_channel: string, event: ReadAloudEvent) => events.push(event),
      postMessage: (
        _channel: string,
        event: ReadAloudEvent,
        transfer: unknown[],
      ) => {
        events.push(event);
        ports.push(...transfer);
      },
      once: () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
    },
  };
}

let root: string;
let server: Server;
let baseUrl: string;
let requests: string[];
let corrupt: string | null;
let files: Map<string, Buffer>;
let handlers: CoreVoiceHandlers;

function voices(): VoiceModelManifestEntry {
  files = new Map<string, Buffer>([
    ['kokoro/config.json', bytes('cfg', 2_000)],
    ['kokoro/decoder.model.ort', bytes('dec', 400_000)],
    ['kokoro/voices/am_adam.kokorovoice', bytes('adam', 9_000)],
  ]);
  const list = [...files].map(([path, data]) => ({
    path,
    sizeBytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  }));
  return {
    id: 'kokoro-golden-v1',
    displayName: 'English voices (test)',
    language: 'en-US',
    license: 'Apache-2.0',
    source: 'synthesis',
    voices: [{ id: 'am_adam', label: 'Adam' }],
    sizeBytes: list.reduce((total, file) => total + file.sizeBytes, 0),
    files: list,
  };
}

beforeEach(async () => {
  mockHandlers.clear();
  mockState.enabled = true;
  mockState.bridgeSenders.clear();
  mockState.workers = [];
  mockState.flagListeners = [];
  mockState.flagUnsubscribed = 0;
  mockState.quitHooks = [];
  root = mkdtempSync(join(tmpdir(), 'read-aloud-'));
  mockState.modelsDir = join(root, 'models');
  mockState.entry = voices();
  requests = [];
  corrupt = null;
  server = createServer((request, response) => {
    const path = decodeURIComponent((request.url ?? '/').slice(1));
    requests.push(path);
    const data = files.get(path);
    if (!data) {
      response.writeHead(404).end();
      return;
    }
    const body = path === corrupt ? bytes('tampered', data.length) : data;
    response.writeHead(200, { 'content-length': body.length });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const host = createDesktopDictationHost({
    supported: () => mockState.enabled,
    modelsDir: mockState.modelsDir,
    baseUrl,
    fetch: (url, init) => fetch(url, init),
  });
  handlers = createCoreVoiceHandlers(host, { model: mockState.entry });
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: VOICE_QUERY_DEFINITIONS,
      instructions: VOICE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
  registerReadAloudHandlers(dispatcher, () => caller);
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

/** Like Electron's invoke: a handler that throws answers with a rejection. */
async function invoke(
  channel: string,
  window: { sender: unknown },
  request: unknown,
): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler({ sender: window.sender }, request);
}

/** Resolves once `events` holds a state event matching `state`. */
async function until(
  events: readonly ReadAloudEvent[],
  state: string,
  sessionId?: string,
): Promise<ReadAloudEvent> {
  for (let i = 0; i < 400; i += 1) {
    const found = events.find(
      (event) =>
        event.type === 'state' &&
        event.state === state &&
        (sessionId === undefined || event.sessionId === sessionId),
    );
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no ${state} event in ${JSON.stringify(events)}`);
}

const SESSION_A = 'session-aaaaaaaa';
const SESSION_B = 'session-bbbbbbbb';

describe('read aloud through voice:read-aloud', () => {
  it('a first read downloads the voices with progress, then reads every sentence in the chosen voice', async () => {
    const window = sender(1);
    await invoke(IPC_CHANNELS.voiceReadAloud, window, {
      op: 'start',
      sessionId: SESSION_A,
      sentences: ['Hello there.', 'Code skipped.', 'Goodbye.'],
    });
    await until(window.events, 'playing');
    const states = window.events.flatMap((event) =>
      event.type === 'state' ? [event.state] : [],
    );
    expect(states[0]).toBe('preparing');
    expect(states.slice(-2)).toEqual(['loading', 'playing']);
    expect(requests.sort()).toEqual([...files.keys()].sort());

    // The engine gets the verified directory, the chosen voice and speed,
    // a paced output port for this session, and every sentence in order.
    const [worker] = mockState.workers;
    expect(worker?.files).toEqual({
      root: join(mockState.modelsDir, 'kokoro-golden-v1'),
      voice: 'am_adam',
      speed: 1.25,
    });
    expect(worker?.transferred).toEqual([{ type: 'output', paced: true }]);
    expect(window.ports).toHaveLength(1);
    expect(
      worker?.commands.flatMap((command) =>
        command.type === 'speak' ? [[command.id, command.text]] : [],
      ),
    ).toEqual([
      [`${SESSION_A}-0`, 'Hello there.'],
      [`${SESSION_A}-1`, 'Code skipped.'],
      [`${SESSION_A}-2`, 'Goodbye.'],
    ]);

    // The window played the last sentence: the session finished, which
    // reads apart from a stop.
    await invoke(IPC_CHANNELS.voiceReadAloud, window, {
      op: 'played',
      sessionId: SESSION_A,
    });
    expect(window.events.at(-1)).toMatchObject({
      type: 'state',
      sessionId: SESSION_A,
      state: 'finished',
    });

    // Settings reads the voices installed, with no second download.
    const status = (await invoke(IPC_CHANNELS.voiceModel, window, {
      op: 'status',
    })) as VoiceModelStatus;
    expect(status).toMatchObject({ state: 'installed' });
  });

  it('plays one reply at a time: a second start stops the first, in another window too', async () => {
    const first = sender(1);
    const second = sender(2);
    await invoke(IPC_CHANNELS.voiceReadAloud, first, {
      op: 'start',
      sessionId: SESSION_A,
      sentences: ['First reply.'],
    });
    await until(first.events, 'playing');
    await invoke(IPC_CHANNELS.voiceReadAloud, second, {
      op: 'start',
      sessionId: SESSION_B,
      sentences: ['Second reply.'],
    });
    await until(second.events, 'playing');
    expect(first.events.at(-1)).toMatchObject({
      sessionId: SESSION_A,
      state: 'stopped',
    });
    // One engine serves both; the second session's start drops whatever the
    // first left queued.
    expect(mockState.workers).toHaveLength(1);
    const commands = mockState.workers[0]?.commands ?? [];
    const lastCancel = commands.findLast(
      (command) => command.type === 'cancel',
    );
    const secondSpeak = commands.find(
      (command) => command.type === 'speak' && command.text === 'Second reply.',
    );
    expect(lastCancel?.type === 'cancel' && lastCancel.epoch).toBe(
      secondSpeak?.type === 'speak' && secondSpeak.epoch,
    );

    // The same button stops it; another window can't.
    await invoke(IPC_CHANNELS.voiceReadAloud, first, {
      op: 'stop',
      sessionId: SESSION_B,
    });
    expect(second.events.at(-1)).toMatchObject({ state: 'playing' });
    await invoke(IPC_CHANNELS.voiceReadAloud, second, {
      op: 'stop',
      sessionId: SESSION_B,
    });
    expect(second.events.at(-1)).toMatchObject({
      sessionId: SESSION_B,
      state: 'stopped',
    });
  });

  it('skips a sentence that fails to synthesize and keeps reading; only the engine stopping ends the reply', async () => {
    const window = sender(1);
    await invoke(IPC_CHANNELS.voiceReadAloud, window, {
      op: 'start',
      sessionId: SESSION_A,
      sentences: ['First.', 'Unsayable.', 'Last.'],
    });
    await until(window.events, 'playing');
    const [worker] = mockState.workers;
    const speak = worker?.commands.find((command) => command.type === 'speak');
    const epoch = speak?.type === 'speak' ? speak.epoch : -1;
    // The worker still sends the window an empty end for that sentence, so
    // playback moves on to the next one.
    worker?.emit({ type: 'error', code: 'synthesis_failed', epoch });
    expect(window.events.at(-1)).toMatchObject({
      sessionId: SESSION_A,
      state: 'playing',
    });
    await invoke(IPC_CHANNELS.voiceReadAloud, window, {
      op: 'played',
      sessionId: SESSION_A,
    });
    expect(window.events.at(-1)).toMatchObject({
      sessionId: SESSION_A,
      state: 'finished',
    });

    await invoke(IPC_CHANNELS.voiceReadAloud, window, {
      op: 'start',
      sessionId: SESSION_B,
      sentences: ['Another reply.'],
    });
    await until(window.events, 'playing', SESSION_B);
    worker?.exit();
    expect(window.events.at(-1)).toMatchObject({
      sessionId: SESSION_B,
      state: 'failed',
      reason: 'engine_failed',
    });
  });

  it('at quit, stops the reply, unloads the engine and lets go of the voice flag', async () => {
    const window = sender(1);
    await invoke(IPC_CHANNELS.voiceReadAloud, window, {
      op: 'start',
      sessionId: SESSION_A,
      sentences: ['A long reply.'],
    });
    await until(window.events, 'playing');
    expect(mockState.quitHooks).toHaveLength(1);
    mockState.quitHooks.forEach((hook) => hook());
    expect(window.events.at(-1)).toMatchObject({
      sessionId: SESSION_A,
      state: 'stopped',
    });
    expect(mockState.flagUnsubscribed).toBe(1);
    await Promise.resolve();
    expect(mockState.workers[0]?.killed).toBe(true);
  });

  it('turning voice features off mid-reply stops it and unloads the engine', async () => {
    const window = sender(1);
    await invoke(IPC_CHANNELS.voiceReadAloud, window, {
      op: 'start',
      sessionId: SESSION_A,
      sentences: ['A long reply.'],
    });
    await until(window.events, 'playing');
    mockState.enabled = false;
    mockState.flagListeners.forEach((listener) => listener());
    expect(window.events.at(-1)).toMatchObject({
      sessionId: SESSION_A,
      state: 'stopped',
    });
    await Promise.resolve();
    expect(mockState.workers[0]?.killed).toBe(true);
  });

  it('rejects a corrupt voice file and says why, installing nothing', async () => {
    corrupt = 'kokoro/decoder.model.ort';
    const window = sender(1);
    await invoke(IPC_CHANNELS.voiceReadAloud, window, {
      op: 'start',
      sessionId: SESSION_A,
      sentences: ['Hello.'],
    });
    const failed = await until(window.events, 'failed');
    expect(failed).toMatchObject({ reason: 'download_failed' });
    expect(
      failed.type === 'state' && failed.state === 'failed' && failed.message,
    ).toContain('checksum');
    expect(mockState.workers).toHaveLength(0);
  });

  it('with voice features off, nothing downloads or plays', async () => {
    mockState.enabled = false;
    const window = sender(1);
    await invoke(IPC_CHANNELS.voiceReadAloud, window, {
      op: 'start',
      sessionId: SESSION_A,
      sentences: ['Hello.'],
    });
    expect(window.events).toEqual([
      {
        type: 'state',
        sessionId: SESSION_A,
        state: 'failed',
        reason: 'disabled',
      },
    ]);
    const status = (await invoke(IPC_CHANNELS.voiceModel, window, {
      op: 'install',
    })) as VoiceModelStatus;
    expect(status.state).toBe('unsupported');
    expect(requests).toEqual([]);
    expect(mockState.workers).toHaveLength(0);
  });

  it('refuses a Remote Control bridge', async () => {
    mockState.bridgeSenders.add(7);
    const bridge = sender(7);
    await expect(
      invoke(IPC_CHANNELS.voiceReadAloud, bridge, {
        op: 'start',
        sessionId: SESSION_A,
        sentences: ['Hello.'],
      }),
    ).rejects.toThrow('own windows');
    await expect(
      invoke(IPC_CHANNELS.voiceModel, bridge, { op: 'install' }),
    ).rejects.toThrow('own windows');
    expect(requests).toEqual([]);
  });
});

describe('the speech engine loads on first use and unloads when idle', () => {
  it('starts once, survives back-to-back reads, and unloads a minute after the last', async () => {
    const timers: { callback: () => void; ms: number }[] = [];
    let handle = 0;
    const started: FakeWorker[] = [];
    const service = new ReadAloudService({
      enabled: (): boolean => true,
      modelStatus: (): Promise<never> => Promise.reject(new Error('unused')),
      installModel: (): Promise<never> => Promise.reject(new Error('unused')),
      modelDirectory: (): Promise<string> => Promise.resolve('/voices'),
      voiceSettings: (): Promise<{ voice: string; speed: number }> =>
        Promise.resolve({ voice: 'af_heart', speed: 1 }),
      startWorker: (files): Promise<SpeechWorker> => {
        const worker = mockWorker(files);
        started.push(worker);
        return Promise.resolve(worker);
      },
      newChannel: (): { port1: never; port2: never } => ({
        port1: new FakePort() as never,
        port2: new FakePort() as never,
      }),
      timers: {
        setTimeout: (callback, ms): NodeJS.Timeout => {
          timers.push({ callback, ms });
          handle += 1;
          return handle as unknown as NodeJS.Timeout;
        },
        clearTimeout: (): void => undefined,
      },
    });
    const owner = {
      id: 1,
      send: (): void => undefined,
      onGone: () => (): void => undefined,
    };
    expect(service.engineLoaded).toBe(false);
    await service.start(owner, SESSION_A, ['One.']);
    service.played(owner, SESSION_A);
    await service.start(owner, SESSION_B, ['Two.']);
    expect(started).toHaveLength(1);
    service.played(owner, SESSION_B);
    const idle = timers.at(-1);
    expect(idle?.ms).toBe(60_000);
    idle?.callback();
    await Promise.resolve();
    expect(service.engineLoaded).toBe(false);
    expect(started[0]?.killed).toBe(true);
  });
});

describe('the pronunciation dictionary the speech engine reads', () => {
  it('keeps only the careful reading where the engine would say a casual one, and leaves every other word alone', () => {
    const dictionary = [
      "don't\tdˈoʊn",
      "don't\tdˈoʊnt",
      "i'm\təm",
      "i'm\tˈaɪm",
      "isn't\tɪzənt",
      "isn't\tˈɪzən",
      "isn't\tˈɪzənt",
      'around\tɚˈaʊn',
      'around\tɚˈaʊnd',
      'requests\tɹikwˈɛs',
      'requests\tɹikwˈɛsts',
      // Function words keep their light reading; other variants stay.
      'was\twəz',
      'was\twˈɑz',
      'kong\tkˈɔŋ',
      'kong\tkˈɔŋɡ',
      'hello\thəlˈoʊ',
      '',
    ].join('\n');
    const encoded = new TextEncoder().encode(dictionary);
    const other = new Uint8Array([1, 2, 3]);
    const assets = withCarefulReadings(
      new Map([
        [PRONUNCIATION_DICTIONARY, encoded],
        ['kokoro/config.json', other],
      ]),
    );
    expect(
      new TextDecoder()
        .decode(assets.get(PRONUNCIATION_DICTIONARY))
        .split('\n'),
    ).toEqual([
      "don't\tdˈoʊnt",
      "i'm\tˈaɪm",
      "isn't\tˈɪzənt",
      'around\tɚˈaʊnd',
      'requests\tɹikwˈɛsts',
      'was\twəz',
      'was\twˈɑz',
      'kong\tkˈɔŋ',
      'kong\tkˈɔŋɡ',
      'hello\thəlˈoʊ',
      '',
    ]);
    expect(assets.get('kokoro/config.json')).toBe(other);
  });
});
