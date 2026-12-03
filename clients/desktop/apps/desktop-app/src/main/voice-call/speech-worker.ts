/**
 * The voice call's speech engines, in their own utility process: streaming
 * recognition (`role: 'asr'`) or synthesis (`role: 'tts'`), both with
 * Moonshine Voice on this computer. A crash or a slow model never blocks
 * main.
 *
 * Audio moves on the MessagePort main hands over at `init`, straight to and
 * from the call's media window; main sees only text and control messages.
 * Nothing here writes audio or text anywhere.
 */
import type { MessagePortMain, ParentPort } from 'electron';
import type { AsrModelFiles, TtsModelFiles } from './config';
import { loadMoonshineRecognizer } from './moonshine-asr';
import { loadMoonshineSynthesizer } from './moonshine-tts';
import {
  isSpeechWorkerCommand,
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
