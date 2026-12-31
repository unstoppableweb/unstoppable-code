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

const PACED_AHEAD = 4;
const CLOUD_IN_FLIGHT = 2;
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

const MAX_WAITING_AUDIO_FRAMES = 3_000;

export async function runDictation(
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
        const kept = waiting.filter(
          (queued) => !('take' in queued) || queued.take !== command.take,
        );
        waiting.splice(0, waiting.length, ...kept);
        waitingAudio = kept.filter(({ type }) => type === 'audio').length;
        return;
      }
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
      } catch {}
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
    if (take !== null && text.length <= MAX_TRANSCRIPT)
      send(parent, { type: 'transcript', take, text, final: false });
  });
  send(parent, { type: 'ready' });
  for (const command of waiting.splice(0)) apply(command);
}

interface TtsJob {
  readonly id: string;
  readonly text: string;
  readonly epoch: number;
  readonly kokoroReadings: boolean;
  readonly cue: VoiceDeliveryCue | undefined;
  requested: boolean;
  audio: { samples: Float32Array; sampleRate: number } | null;
  timer: NodeJS.Timeout | null;
  readonly askedAt: number;
}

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
  let port = initialPort;
  let paced = false;
  let ahead = 0;

  const post = (message: VoiceSpeechAudio): void => port?.postMessage(message);

  const clearTimer = (job: TtsJob): void => {
    if (job.timer !== null) clearTimeout(job.timer);
    job.timer = null;
  };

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
        if (mode === 'local') failLocal();
      },
    );
  };

  const failLocal = (): void => {
    for (const job of pending) clearTimer(job);
    pending.length = 0;
    send(parent, { type: 'error', code: 'model_load_failed', epoch });
  };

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
        await new Promise<void>((done) => setImmediate(done));
      }
    } finally {
      busy = false;
    }
  }

  const pumpCloud = (): void => {
    if (mode !== 'cloud') return;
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

  const fallBack = (): void => {
    if (mode !== 'cloud') return;
    mode = 'local';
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
        epoch = Math.max(epoch, data.epoch);
        for (const job of pending) clearTimer(job);
        pending.length = 0;
        ahead = 0;
      }
    },
  );
  if (files.kind === 'local') {
    tts = await loadMoonshineSynthesizer(files);
    void drainLocal();
  } else {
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
