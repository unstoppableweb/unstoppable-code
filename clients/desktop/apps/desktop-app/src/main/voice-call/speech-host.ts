import { join } from 'node:path';
import {
  MessageChannelMain,
  utilityProcess,
  type MessagePortMain,
  type UtilityProcess,
} from 'electron';
import type { AsrModelFiles, TtsModelFiles } from './config';
import {
  isSpeechWorkerEvent,
  type SpeechWorkerCommand,
  type SpeechWorkerEvent,
} from './speech-protocol';

const WORKER_ENTRY_FILENAME = 'voice-call-speech-worker.js';
/** Loading a model can take a few seconds on a cold disk. */
const READY_TIMEOUT_MS = 30_000;
/**
 * Dictation's audio waits in the worker while the model loads, so a slow
 * first load (a cold disk, an older Mac) only delays the words; it is given
 * longer before the take fails.
 */
const DICTATION_READY_TIMEOUT_MS = 90_000;

export interface SpeechWorker {
  post(command: SpeechWorkerCommand): void;
  /** Sends `command` with `port` transferred (synthesis `output`). */
  transfer(command: SpeechWorkerCommand, port: MessagePortMain): void;
  onEvent(listener: (event: SpeechWorkerEvent) => void): void;
  onExit(listener: () => void): void;
  kill(): void;
}

export interface SpeechEngines {
  readonly asr: SpeechWorker;
  readonly tts: SpeechWorker;
  /** The media window's ends of the two audio ports. */
  readonly mediaPorts: { asr: MessagePortMain; tts: MessagePortMain };
  close(): void;
}

/** A worker that was just forked, and its start. */
export interface ForkedSpeechWorker {
  readonly worker: SpeechWorker;
  /** Settles once the model loaded; rejects (and kills it) if it can't. */
  readonly ready: Promise<void>;
}

function forkWorker(
  role: 'asr' | 'tts' | 'dictation',
  port: MessagePortMain | null,
  models: { asr?: AsrModelFiles; tts?: TtsModelFiles },
  readyTimeoutMs = READY_TIMEOUT_MS,
): ForkedSpeechWorker {
  const child: UtilityProcess = utilityProcess.fork(
    join(__dirname, WORKER_ENTRY_FILENAME),
    [],
    { serviceName: `voice-call-${role}`, stdio: 'ignore' },
  );
  const listeners = new Set<(event: SpeechWorkerEvent) => void>();
  const exitListeners = new Set<() => void>();
  let exited = false;
  child.on('message', (message: unknown) => {
    if (!isSpeechWorkerEvent(message)) return;
    for (const listener of listeners) listener(message);
  });
  child.once('exit', () => {
    exited = true;
    for (const listener of exitListeners) listener();
  });
  const worker: SpeechWorker = {
    post(command) {
      if (!exited) child.postMessage(command);
    },
    transfer(command, transferred) {
      if (exited) transferred.close();
      else child.postMessage(command, [transferred]);
    },
    onEvent(listener) {
      listeners.add(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
    },
    kill() {
      if (!exited) child.kill();
    },
  };
  child.postMessage({ type: 'init', role, ...models }, port ? [port] : []);
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.kill();
      reject(new Error(`voice-call ${role} worker did not start`));
    }, readyTimeoutMs);
    const settle = (event: SpeechWorkerEvent): void => {
      if (event.type === 'ready') {
        clearTimeout(timer);
        listeners.delete(settle);
        resolve();
      } else if (event.type === 'error') {
        clearTimeout(timer);
        listeners.delete(settle);
        worker.kill();
        reject(new Error(`voice-call ${role} worker failed: ${event.code}`));
      }
    };
    listeners.add(settle);
    worker.onExit(() => {
      clearTimeout(timer);
      reject(new Error(`voice-call ${role} worker exited`));
    });
  });
  return { worker, ready };
}

async function startWorker(
  role: 'asr' | 'tts',
  port: MessagePortMain | null,
  models: { asr?: AsrModelFiles; tts?: TtsModelFiles },
): Promise<SpeechWorker> {
  const { worker, ready } = forkWorker(role, port, models);
  await ready;
  return worker;
}

/** Starts recognition and synthesis for one call. */
export async function startSpeechEngines(models: {
  asr: AsrModelFiles;
  tts: TtsModelFiles;
}): Promise<SpeechEngines> {
  const asrChannel = new MessageChannelMain();
  const ttsChannel = new MessageChannelMain();
  const results = await Promise.allSettled([
    startWorker('asr', asrChannel.port1, { asr: models.asr }),
    startWorker('tts', ttsChannel.port1, { tts: models.tts }),
  ]);
  const [asr, tts] = results;
  if (asr.status === 'rejected' || tts.status === 'rejected') {
    if (asr.status === 'fulfilled') asr.value.kill();
    if (tts.status === 'fulfilled') tts.value.kill();
    asrChannel.port2.close();
    ttsChannel.port2.close();
    const reason: unknown =
      asr.status === 'rejected'
        ? asr.reason
        : tts.status === 'rejected'
          ? tts.reason
          : undefined;
    throw reason instanceof Error
      ? reason
      : new Error('voice-call speech engines failed to start');
  }
  return {
    asr: asr.value,
    tts: tts.value,
    mediaPorts: { asr: asrChannel.port2, tts: ttsChannel.port2 },
    close() {
      asr.value.kill();
      tts.value.kill();
    },
  };
}

/**
 * Starts synthesis alone, for read aloud (CAN-8467). It gets an output
 * port per session through `output`, and stays loaded between sessions
 * until its owner kills it.
 */
export function startSynthesisWorker(
  tts: TtsModelFiles,
): Promise<SpeechWorker> {
  return startWorker('tts', null, { tts });
}

/**
 * Forks recognition for the composer's dictation (macOS), with voice mode's
 * engine and model. It takes commands at once: those sent before `ready`
 * wait in the worker until the model loads.
 */
export function forkDictationWorker(asr: AsrModelFiles): ForkedSpeechWorker {
  return forkWorker('dictation', null, { asr }, DICTATION_READY_TIMEOUT_MS);
}
