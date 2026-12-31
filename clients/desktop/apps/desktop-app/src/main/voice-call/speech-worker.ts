/**
 * The speech engines, in their own utility process: a voice call's
 * streaming recognition (`role: 'asr'`), synthesis (`role: 'tts'`), or the
 * composer's dictation (`role: 'dictation'`, macOS), all with Moonshine
 * Voice on this computer. A crash or a slow model never blocks main.
 *
 * A call's audio moves on the MessagePort main hands over at `init`,
 * straight to and from the call's media window; main sees only text and
 * control messages, except the paid cloud voice's audio, which main fetches
 * from the web core and passes here to post on that port. Dictation's audio
 * comes from main, which relays the composer's microphone as the dictation
 * helper on Linux receives it. Nothing here writes audio or text anywhere.
 */
import type { MessagePortMain, ParentPort } from 'electron';
import type { VoiceDeliveryCue } from '@canopy/protocol/canopy-core';
import {
  localTtsFiles,
  type AsrModelFiles,
  type LocalTtsFiles,
  type TtsModelFiles,
} from './config';
import { kokoroReadings } from './kokoro-readings';
import {
  loadMoonshineDictation,
  loadMoonshineRecognizer,
  type DictationRecognizer,
} from './moonshine-asr';
import { loadMoonshineSynthesizer, type Synthesizer } from './moonshine-tts';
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
/** Cloud phrases main synthesizes at once for one session. */
const CLOUD_IN_FLIGHT = 2;
/**
 * A cloud phrase main has not answered by now counts as a fallback. A
 * backstop: main's own deadline for a phrase (18 s) is shorter.
 */
const CLOUD_ANSWER_TIMEOUT_MS = 20_000;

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

interface TtsJob {
  readonly id: string;
  readonly text: string;
  readonly epoch: number;
  readonly kokoroReadings: boolean;
  /** Cloud mode only: the phrase's delivery cue, passed on to main. */
  readonly cue: VoiceDeliveryCue | undefined;
  /** Cloud mode: asked of main (`synthesize`), answered or not. */
  requested: boolean;
  /** Cloud mode: main's audio, waiting for earlier phrases to be posted. */
  audio: { samples: Float32Array; sampleRate: number } | null;
  /** Cloud mode: the backstop for main's answer. */
  timer: NodeJS.Timeout | null;
  /** When `speak` asked for it, for its `phrase-audio` timing. */
  readonly askedAt: number;
}

/**
 * Synthesis for one engine. A local config speaks with Kokoro, as it always
 * has. A cloud config starts in cloud mode: each phrase goes to main as
 * `synthesize`, up to {@link CLOUD_IN_FLIGHT} at once, and its audio is
 * posted in phrase order. Main's first `fallback` (or a phrase it leaves
 * unanswered) switches the session to Kokoro: every phrase not yet posted,
 * earlier or later than the failed one, is then spoken locally in order, and
 * any cloud answer that arrives afterwards is dropped, so the voice never
 * switches back. Only a new `output` port (the next read aloud) starts in
 * cloud mode again; a cancel never does, so a call that fell back stays on
 * the local voice.
 */
async function runTts(
  parent: ParentPort,
  initialPort: MessagePortMain | undefined,
  files: TtsModelFiles,
): Promise<void> {
  let local: LocalTtsFiles | null = localTtsFiles(files);
  let tts: Synthesizer | null = null;
  let loading = false;
  let mode: 'cloud' | 'local' = files.kind;
  const pending: TtsJob[] = [];
  let epoch = 0;
  let busy = false;
  // A call's port arrives with `init`; read aloud sends one per session.
  let port = initialPort;
  let paced = false;
  /** Phrases sent on a paced output that it has not reported played. */
  let ahead = 0;

  const post = (message: VoiceSpeechAudio): void => port?.postMessage(message);

  const clearTimer = (job: TtsJob): void => {
    if (job.timer !== null) clearTimeout(job.timer);
    job.timer = null;
  };

  /** Loads Kokoro once its files are known; a failure in local mode ends the session. */
  const loadLocal = (): void => {
    if (tts !== null || loading || local === null) return;
    loading = true;
    loadMoonshineSynthesizer(local).then(
      (loaded) => {
        loading = false;
        tts = loaded;
        void drainLocal();
      },
      () => {
        loading = false;
        // Cloud mode keeps speaking; a fallback tries the load again. In
        // local mode this ends the session the way a failed load always has.
        if (mode === 'local') failLocal();
      },
    );
  };

  /** Kokoro could not load after a fallback: the existing load error. */
  const failLocal = (): void => {
    for (const job of pending) clearTimer(job);
    pending.length = 0;
    send(parent, { type: 'error', code: 'model_load_failed', epoch });
  };

  /** Posts one phrase's audio (or none) and its `end`. */
  const postPhrase = (
    job: TtsJob,
    audio: { samples: Float32Array; sampleRate: number } | null,
  ): void => {
    if (audio !== null && job.epoch === epoch) {
      post({
        type: 'audio',
        id: job.id,
        epoch: job.epoch,
        sampleRate: audio.sampleRate,
        samples: audio.samples,
      });
      send(parent, {
        type: 'phrase-audio',
        id: job.id,
        waitMs: Date.now() - job.askedAt,
      });
    }
    // Every phrase ends with `end`, audio or not. A paced output counts it
    // ahead until the window reports it `played`; the window acknowledges
    // an empty `end` at once (VoiceAudioEngine finishIfDone), so a phrase
    // that failed frees its slot too. A window that left an empty `end`
    // unacknowledged would stall synthesis after PACED_AHEAD failures.
    post({ type: 'end', id: job.id, epoch: job.epoch });
    if (paced) ahead += 1;
  };

  async function drainLocal(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        if (mode !== 'local' || tts === null) break;
        if (paced && ahead >= PACED_AHEAD) break;
        const job = pending.shift();
        if (!job) break;
        if (job.epoch !== epoch) continue;
        let audio: { samples: Float32Array; sampleRate: number } | null = null;
        try {
          audio = tts.synthesize(
            job.kokoroReadings ? kokoroReadings(job.text) : job.text,
          );
        } catch {
          send(parent, {
            type: 'error',
            code: 'synthesis_failed',
            epoch: job.epoch,
          });
        }
        postPhrase(job, audio);
        // Synthesis blocks this process; a cancel that arrived meanwhile is
        // read before the next phrase starts.
        await new Promise<void>((done) => setImmediate(done));
      }
    } finally {
      busy = false;
    }
  }

  /** Cloud mode: posts answered phrases in order, then asks for more. */
  const pumpCloud = (): void => {
    if (mode !== 'cloud') return;
    // A phrase from another epoch is skipped, as in local mode: asked of
    // main, it would be billed, and its answer is dropped, so it would hold
    // the queue until the backstop fell back.
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const job = pending[index];
      if (job === undefined || job.epoch === epoch) continue;
      clearTimer(job);
      pending.splice(index, 1);
    }
    for (;;) {
      const head = pending[0];
      if (head === undefined || head.audio === null) break;
      pending.shift();
      postPhrase(head, head.audio);
    }
    let inFlight = 0;
    let requested = 0;
    for (const job of pending) {
      if (!job.requested) continue;
      requested += 1;
      if (job.audio === null) inFlight += 1;
    }
    for (const job of pending) {
      if (inFlight >= CLOUD_IN_FLIGHT) break;
      // Phrases asked of main count toward the paced output's lead, so a
      // stopped read aloud wastes at most a few billed phrases.
      if (paced && ahead + requested >= PACED_AHEAD) break;
      if (job.requested) continue;
      job.requested = true;
      inFlight += 1;
      requested += 1;
      job.timer = setTimeout(() => {
        job.timer = null;
        if (mode === 'cloud' && pending.includes(job)) fallBack();
      }, CLOUD_ANSWER_TIMEOUT_MS);
      send(parent, {
        type: 'synthesize',
        id: job.id,
        epoch: job.epoch,
        text: job.text,
        ...(job.cue === undefined ? {} : { cue: job.cue }),
      });
    }
  };

  /** Switches the session to the local voice, once. */
  const fallBack = (): void => {
    if (mode !== 'cloud') return;
    mode = 'local';
    // Unposted cloud audio, even of a later phrase, is spoken again locally:
    // posting it after a local phrase would switch the voice back.
    for (const job of pending) {
      clearTimer(job);
      job.requested = false;
      job.audio = null;
    }
    if (tts !== null) void drainLocal();
    else loadLocal();
  };

  const pump = (): void => {
    if (mode === 'cloud') pumpCloud();
    else void drainLocal();
  };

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
        // A new session tries the configured voice again.
        mode = files.kind;
        port.on('message', ({ data: message }: { data: unknown }) => {
          if (!isVoiceSpeechPlayed(message)) return;
          ahead = Math.max(0, ahead - 1);
          pump();
        });
        port.start();
      } else if (data.type === 'speak') {
        pending.push({
          id: data.id,
          text: data.text,
          epoch: data.epoch,
          kokoroReadings: data.kokoroReadings === true,
          cue: data.cue,
          requested: false,
          audio: null,
          timer: null,
          askedAt: Date.now(),
        });
        pump();
      } else if (data.type === 'synthesized') {
        // After a fallback, or for a phrase cancelled or unknown: dropped.
        if (mode !== 'cloud' || data.epoch !== epoch) return;
        const job = pending.find(
          (candidate) =>
            candidate.id === data.id &&
            candidate.epoch === data.epoch &&
            candidate.requested &&
            candidate.audio === null,
        );
        if (job === undefined) return;
        clearTimer(job);
        if (
          data.outcome === 'audio' &&
          data.samples !== undefined &&
          data.sampleRate !== undefined
        ) {
          job.audio = { samples: data.samples, sampleRate: data.sampleRate };
          pumpCloud();
        } else fallBack();
      } else if (data.type === 'local-voices') {
        local ??= data.tts;
        loadLocal();
      } else if (data.type === 'cancel') {
        // Never backwards: a late cancel can't clear a newer session.
        epoch = Math.max(epoch, data.epoch);
        for (const job of pending) clearTimer(job);
        pending.length = 0;
        ahead = 0;
      }
    },
  );
  if (files.kind === 'local') {
    // As always: ready once the voice loaded; a failed load rejects.
    tts = await loadMoonshineSynthesizer(files);
    void drainLocal();
  } else {
    // The cloud voice is ready at once. The local voice loads beside it
    // for a fallback, or waits for `local-voices` when not installed.
    loadLocal();
  }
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
