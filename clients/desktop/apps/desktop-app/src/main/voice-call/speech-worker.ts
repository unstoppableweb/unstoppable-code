/**
 * The speech engines, in their own utility process: a voice call's
 * streaming recognition (`role: 'asr'`), synthesis (`role: 'tts'`), or the
 * composer's dictation (`role: 'dictation'`, macOS), all with Moonshine
 * Voice on this computer. A crash or a slow model never blocks main.
 *
 * A call's audio moves on the MessagePort main hands over at `init`,
 * straight to and from the call's media window; main sees only text and
 * control messages. Dictation's audio comes from main, which relays the
 * composer's microphone as the dictation helper on Linux receives it.
 * Nothing here writes audio or text anywhere.
 */
import type { MessagePortMain, ParentPort } from 'electron';
import type { AsrModelFiles, TtsModelFiles } from './config';
import {
  loadMoonshineDictation,
  loadMoonshineRecognizer,
  type DictationRecognizer,
} from './moonshine-asr';
import { loadMoonshineSynthesizer } from './moonshine-tts';
import {
  isSpeechWorkerCommand,
  MAX_TRANSCRIPT,
  type SpeechWorkerCommand,
  type SpeechWorkerEvent,
} from './speech-protocol';
import {
  isVoiceSpeechPlayed,
  type VoiceSpeechAudio,
} from '@canopy/desktop-shared/voice-call/media-channels';

/** Phrases a paced output may synthesize ahead of playback. */
const PACED_AHEAD = 4;

function send(parent: ParentPort, event: SpeechWorkerEvent): void {
  parent.postMessage(event);
}

async function runAsr(
  parent: ParentPort,
  port: MessagePortMain,
  files: AsrModelFiles,
): Promise<void> {
  const recognizer = await loadMoonshineRecognizer(files, {
    partial: (text) => send(parent, { type: 'partial', text }),
    final: (text) => send(parent, { type: 'final', text }),
  });
  let listening = true;
  port.on('message', ({ data }: { data: unknown }) => {
    if (!listening) return;
    if (
      !(data instanceof Float32Array) ||
      data.length === 0 ||
      data.length > 16_000
    )
      return;
    recognizer.accept(data);
  });
  port.start();
  parent.on('message', ({ data }: { data: unknown }) => {
    if (!isSpeechWorkerCommand(data)) return;
    if (data.type === 'listen') {
      listening = data.on;
      recognizer.reset();
    }
  });
  send(parent, { type: 'ready' });
}

/** Audio frames dictation keeps while the model loads (the composer's are 100 ms). */
const MAX_WAITING_AUDIO_FRAMES = 3_000;

/**
 * Dictation takes, one at a time. Commands that arrive while the model
 * loads wait for it, so a take's first words are heard even when the
 * person starts speaking before the engine is ready.
 */
async function runDictation(
  parent: ParentPort,
  files: AsrModelFiles,
): Promise<void> {
  let recognizer: DictationRecognizer | null = null;
  const waiting: SpeechWorkerCommand[] = [];
  let waitingAudio = 0;
  let take: number | null = null;

  const handle = (
    engine: DictationRecognizer,
    command: SpeechWorkerCommand,
  ): void => {
    switch (command.type) {
      case 'take':
        take = command.take;
        engine.begin();
        return;
      case 'audio':
        if (command.take === take) engine.accept(command.samples);
        return;
      case 'finish': {
        if (command.take !== take) return;
        // Longer than an event may carry (hours of speech): keep what fits
        // rather than losing the whole take.
        const text = engine.finish().slice(0, MAX_TRANSCRIPT);
        take = null;
        send(parent, {
          type: 'transcript',
          take: command.take,
          text,
          final: true,
        });
        return;
      }
      case 'discard':
        if (command.take !== take) return;
        take = null;
        engine.discard();
        return;
      default:
        return;
    }
  };

  const apply = (command: SpeechWorkerCommand): void => {
    if (!recognizer) {
      if (command.type === 'discard') {
        // Nothing of a discarded take need be heard once the model loads.
        const kept = waiting.filter(
          (queued) => !('take' in queued) || queued.take !== command.take,
        );
        waiting.splice(0, waiting.length, ...kept);
        waitingAudio = kept.filter(({ type }) => type === 'audio').length;
        return;
      }
      // Audio past the cap (minutes of speech) is dropped; commands never are.
      if (command.type === 'audio' && ++waitingAudio > MAX_WAITING_AUDIO_FRAMES)
        return;
      waiting.push(command);
      return;
    }
    try {
      handle(recognizer, command);
    } catch {
      const failed = take;
      take = null;
      try {
        recognizer.discard();
      } catch {
        // The take is failing already; its stream closes on the next begin.
      }
      if (failed !== null)
        send(parent, {
          type: 'error',
          code: 'transcription_failed',
          take: failed,
        });
    }
  };

  parent.on('message', ({ data }: { data: unknown }) => {
    if (isSpeechWorkerCommand(data)) apply(data);
  });
  recognizer = await loadMoonshineDictation(files, (text) => {
    // An interim too long to send is skipped: the next one, or the final,
    // which fails the take when it is too long, reports what was heard.
    if (take !== null && text.length <= MAX_TRANSCRIPT)
      send(parent, { type: 'transcript', take, text, final: false });
  });
  // Ready first: a take that fails below is the take's error, not the
  // engine's.
  send(parent, { type: 'ready' });
  for (const command of waiting.splice(0)) apply(command);
}

async function runTts(
  parent: ParentPort,
  initialPort: MessagePortMain | undefined,
  files: TtsModelFiles,
): Promise<void> {
  const tts = await loadMoonshineSynthesizer(files);
  const queue: { id: string; text: string; epoch: number }[] = [];
  let epoch = 0;
  let busy = false;
  // A call's port arrives with `init`; read aloud sends one per session.
  let port = initialPort;
  let paced = false;
  /** Phrases sent on a paced output that it has not reported played. */
  let ahead = 0;

  const post = (message: VoiceSpeechAudio): void => port?.postMessage(message);

  async function drain(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        if (paced && ahead >= PACED_AHEAD) break;
        const job = queue.shift();
        if (!job) break;
        if (job.epoch !== epoch) continue;
        try {
          const { samples, sampleRate } = tts.synthesize(job.text);
          if (job.epoch === epoch)
            post({
              type: 'audio',
              id: job.id,
              epoch: job.epoch,
              sampleRate,
              samples,
            });
        } catch {
          send(parent, {
            type: 'error',
            code: 'synthesis_failed',
            epoch: job.epoch,
          });
        }
        // Every phrase ends with `end`, audio or not. A paced output counts
        // it ahead until the window reports it `played`; the window
        // acknowledges an empty `end` at once (VoiceAudioEngine
        // finishIfDone), so a phrase that failed above frees its slot too.
        // A window that left an empty `end` unacknowledged would stall
        // synthesis after PACED_AHEAD failures.
        post({ type: 'end', id: job.id, epoch: job.epoch });
        if (paced) ahead += 1;
        // Synthesis blocks this process; a cancel that arrived meanwhile is
        // read before the next phrase starts.
        await new Promise<void>((done) => setImmediate(done));
      }
    } finally {
      busy = false;
    }
  }

  parent.on(
    'message',
    ({ data, ports }: { data: unknown; ports: MessagePortMain[] }) => {
      if (!isSpeechWorkerCommand(data)) return;
      if (data.type === 'output') {
        const [next] = ports;
        if (!next) return;
        port?.close();
        port = next;
        paced = data.paced === true;
        ahead = 0;
        port.on('message', ({ data: message }: { data: unknown }) => {
          if (!isVoiceSpeechPlayed(message)) return;
          ahead = Math.max(0, ahead - 1);
          void drain();
        });
        port.start();
      } else if (data.type === 'speak') {
        queue.push({ id: data.id, text: data.text, epoch: data.epoch });
        void drain();
      } else if (data.type === 'cancel') {
        // Never backwards: a late cancel can't clear a newer session.
        epoch = Math.max(epoch, data.epoch);
        queue.length = 0;
        ahead = 0;
      }
    },
  );
  port?.start();
  send(parent, { type: 'ready' });
}

const parentPort: ParentPort | undefined = process.parentPort;
if (parentPort) {
  parentPort.once(
    'message',
    (event: { data: unknown; ports: MessagePortMain[] }) => {
      const init = event.data;
      const [port] = event.ports;
      // Recognition always needs its audio port; synthesis may get its
      // output later (`output`).
      if (
        !isSpeechWorkerCommand(init) ||
        init.type !== 'init' ||
        (init.role === 'asr' && !port)
      ) {
        send(parentPort, { type: 'error', code: 'bad_init' });
        process.exit(1);
        return;
      }
      try {
        if (init.role === 'asr' && init.asr && port)
          runAsr(parentPort, port, init.asr).catch(() => {
            send(parentPort, { type: 'error', code: 'model_load_failed' });
          });
        else if (init.role === 'dictation' && init.asr)
          runDictation(parentPort, init.asr).catch(() => {
            send(parentPort, { type: 'error', code: 'model_load_failed' });
          });
        else if (init.role === 'tts' && init.tts)
          runTts(parentPort, port, init.tts).catch(() => {
            send(parentPort, { type: 'error', code: 'model_load_failed' });
          });
        else send(parentPort, { type: 'error', code: 'bad_init' });
      } catch {
        send(parentPort, { type: 'error', code: 'model_load_failed' });
      }
    },
  );
}
