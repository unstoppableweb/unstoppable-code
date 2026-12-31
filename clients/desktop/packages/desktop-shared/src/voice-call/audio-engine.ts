import {
  isVoiceSpeechAudio,
  type VoiceMediaEvent,
  type VoiceSpeechAudio,
  type VoiceSpeechPlayed,
} from './media-channels';

/**
 * A voice call's audio in the browser context that holds it: the hidden
 * media window for a phone call, or the app window for desktop voice mode.
 *
 * - Capture reads one audio track (the phone's, or this computer's echo-
 *   cancelled microphone) into bounded 16 kHz mono frames for recognition.
 * - Playback schedules synthesized phrases into `output`: the track sent to
 *   the phone, or this computer's speakers. A flush stops everything queued.
 *
 * Browser-only (Web Audio and Chromium's MediaStreamTrackProcessor).
 */

const CONTEXT_SAMPLE_RATE = 48_000;
/** The longest speech queued ahead of playback, in seconds. */
const MAX_QUEUED_SECONDS = 45;
/** Recognition input rate, and 20 ms of it per frame. */
const ASR_RATE = 16_000;
const ASR_FRAME = 320;
/** Decoded frames the track reader may hold before it drops the oldest. */
const CAPTURE_QUEUE_FRAMES = 25;

/**
 * Chromium's track reader (Insertable Streams for MediaStreamTrack), which
 * the DOM typings do not list. It works in non-secure pages too, where
 * AudioWorklet does not.
 */
declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack; maxBufferSize?: number });
  readonly readable: ReadableStream<AudioData>;
}

/** Chromium's `sinkId` option, which the DOM typings do not list yet. */
interface SinkAudioContextOptions extends AudioContextOptions {
  sinkId?: { type: 'none' };
}

/** Box-filter downsampling to 16 kHz mono, posted in 20 ms frames. */
class Downsampler {
  private sum = 0;
  private count = 0;
  private step = 0;
  private frame = new Float32Array(ASR_FRAME);
  private filled = 0;

  constructor(
    private readonly ratio: number,
    private readonly emit: (frame: Float32Array) => void,
  ) {}

  push(samples: Float32Array): void {
    for (const sample of samples) {
      this.sum += sample;
      this.count += 1;
      this.step += 1;
      if (this.step < this.ratio) continue;
      this.step -= this.ratio;
      this.frame[this.filled] = this.sum / this.count;
      this.sum = 0;
      this.count = 0;
      this.filled += 1;
      if (this.filled === ASR_FRAME) {
        this.emit(this.frame);
        this.frame = new Float32Array(ASR_FRAME);
        this.filled = 0;
      }
    }
  }
}

export interface VoiceAudioEngineOptions {
  /** `speakers`: this computer's output. `stream`: a track for a peer. */
  readonly output: 'speakers' | 'stream';
  readonly report: (event: VoiceMediaEvent) => void;
  /**
   * The most speech queued ahead of playback, in seconds; later audio is
   * dropped. Read aloud passes `Infinity`, because its synthesis is paced
   * by {@link VoiceAudioEngine.attachSpeech} instead and must drop nothing.
   */
  readonly maxQueuedSeconds?: number;
}

export class VoiceAudioEngine {
  readonly context: AudioContext;
  /** Where speech plays: the speakers, or `stream`'s track. */
  readonly destination: AudioNode;
  /** The outgoing track's stream, for a peer connection (`stream` output). */
  readonly stream: MediaStream | null;
  /**
   * A side tap on every speech source, for {@link outputLevel}: never
   * connected onward, so playback's gain and latency stay as they are.
   */
  private readonly analyser: AnalyserNode;
  private readonly levelSamples: Float32Array<ArrayBuffer>;
  private asrPort: MessagePort | null = null;
  private ttsPort: MessagePort | null = null;
  private listening = true;
  private epoch = 0;
  private nextStart = 0;
  private readonly playing = new Map<string, Set<AudioBufferSourceNode>>();
  private readonly ended = new Set<string>();
  private readers: ReadableStreamDefaultReader<AudioData>[] = [];
  private closed = false;
  private paced = false;
  /**
   * While held, speech that arrives waits here in order instead of
   * playing; null otherwise.
   */
  private held:
    | (
        | {
            readonly id: string;
            readonly sampleRate: number;
            readonly samples: Float32Array;
          }
        | { readonly id: string; readonly end: true }
      )[]
    | null = null;
  private heldSamples = 0;
  /** Held phrases that lost audio at the queue limit. */
  private readonly heldDropped = new Set<string>();

  constructor(private readonly options: VoiceAudioEngineOptions) {
    const contextOptions: SinkAudioContextOptions = {
      sampleRate: CONTEXT_SAMPLE_RATE,
      // A phone call never plays on this computer: render to no device.
      ...(options.output === 'stream' ? { sinkId: { type: 'none' } } : {}),
    };
    this.context = new AudioContext(contextOptions);
    if (options.output === 'stream') {
      const node = this.context.createMediaStreamDestination();
      this.destination = node;
      this.stream = node.stream;
    } else {
      this.destination = this.context.destination;
      this.stream = null;
    }
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 512;
    this.levelSamples = new Float32Array(this.analyser.fftSize);
  }

  /**
   * The speech playing now, from 0 to 1: the RMS of its waveform, scaled
   * as the microphone's meter is. 0 once closed.
   */
  outputLevel(): number {
    if (this.closed) return 0;
    this.analyser.getFloatTimeDomainData(this.levelSamples);
    let sum = 0;
    for (const sample of this.levelSamples) sum += sample * sample;
    return Math.min(1, Math.sqrt(sum / this.levelSamples.length) * 6);
  }

  attachPorts(asr: MessagePort, tts: MessagePort): void {
    if (this.asrPort || this.ttsPort) return;
    this.asrPort = asr;
    this.ttsPort = tts;
    tts.onmessage = (event: MessageEvent<unknown>): void =>
      this.onSpeechAudio(event.data);
    asr.start();
    tts.start();
  }

  /**
   * Plays synthesis from `tts` alone, with no recognition (read aloud,
   * CAN-8467). Each phrase that finishes playing is acknowledged back on
   * the port as `played`, which paces the worker.
   */
  attachSpeech(tts: MessagePort): void {
    if (this.asrPort || this.ttsPort) return;
    this.ttsPort = tts;
    this.paced = true;
    tts.onmessage = (event: MessageEvent<unknown>): void =>
      this.onSpeechAudio(event.data);
    tts.start();
  }

  setListening(on: boolean): void {
    this.listening = on;
  }

  /**
   * Reads `track` into recognition until it ends or the engine closes.
   * Frames are dropped, never queued without bound, when recognition falls
   * behind.
   */
  async capture(track: MediaStreamTrack): Promise<void> {
    const reader = new MediaStreamTrackProcessor({
      track,
      maxBufferSize: CAPTURE_QUEUE_FRAMES,
    }).readable.getReader();
    this.readers.push(reader);
    let downsampler: Downsampler | null = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done || this.closed) return;
      try {
        if (!this.listening || !this.asrPort) continue;
        const port = this.asrPort;
        downsampler ??= new Downsampler(value.sampleRate / ASR_RATE, (frame) =>
          port.postMessage(frame),
        );
        const samples = new Float32Array(value.numberOfFrames);
        value.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
        downsampler.push(samples);
      } finally {
        value.close();
      }
    }
  }

  /**
   * Holds speech that arrives from now on, reporting `held` as each phrase
   * is complete, until {@link release}. A held phrase is whole before it
   * plays, so it never starts and then stalls.
   */
  hold(): void {
    if (this.closed || this.held !== null) return;
    this.held = [];
    this.heldSamples = 0;
    this.heldDropped.clear();
  }

  /** Plays everything held, in order, and stops holding. */
  release(): void {
    const held = this.held;
    this.held = null;
    this.heldSamples = 0;
    if (held === null || this.closed) return;
    for (const part of held) {
      if ('end' in part) {
        this.ended.add(part.id);
        this.finishIfDone(part.id);
      } else this.play(part.id, part.sampleRate, part.samples);
    }
  }

  /** Drops queued and playing speech older than `epoch`. */
  flush(epoch: number): void {
    this.epoch = epoch;
    if (this.held !== null) {
      this.held = [];
      this.heldSamples = 0;
      this.heldDropped.clear();
    }
    for (const sources of this.playing.values()) {
      for (const source of sources) {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // Not started yet.
        }
        source.disconnect();
      }
    }
    this.playing.clear();
    this.ended.clear();
    this.nextStart = 0;
  }

  async resume(): Promise<void> {
    await this.context.resume();
  }

  /** Stops playback and capture and lets go of the audio device. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.flush(this.epoch + 1);
    for (const reader of this.readers) await reader.cancel().catch(() => {});
    this.readers = [];
    this.asrPort?.close();
    this.ttsPort?.close();
    await this.context.close().catch(() => {});
  }

  private onSpeechAudio(message: unknown): void {
    if (this.closed || !isVoiceSpeechAudio(message)) return;
    if (message.epoch < this.epoch) return;
    if (this.held !== null) {
      this.holdPart(message);
      return;
    }
    if (message.type === 'end') {
      this.ended.add(message.id);
      this.finishIfDone(message.id);
      return;
    }
    this.play(message.id, message.sampleRate, message.samples);
  }

  private holdPart(message: VoiceSpeechAudio): void {
    const held = this.held;
    if (held === null) return;
    if (message.type === 'end') {
      held.push({ id: message.id, end: true });
      // Only a whole phrase with audio is ready: a failed one ends with none,
      // and one cut at the queue limit isn't whole.
      if (
        !this.heldDropped.has(message.id) &&
        held.some((part) => part.id === message.id && !('end' in part))
      )
        this.options.report({ type: 'held', id: message.id });
      return;
    }
    // Bounded as the playback queue is: later audio is dropped.
    const limit =
      (this.options.maxQueuedSeconds ?? MAX_QUEUED_SECONDS) *
      message.sampleRate;
    if (this.heldSamples + message.samples.length > limit) {
      this.heldDropped.add(message.id);
      return;
    }
    this.heldSamples += message.samples.length;
    held.push({
      id: message.id,
      sampleRate: message.sampleRate,
      samples: message.samples,
    });
  }

  private play(id: string, sampleRate: number, samples: Float32Array): void {
    const ctx = this.context;
    const now = ctx.currentTime;
    if (
      this.nextStart - now >
      (this.options.maxQueuedSeconds ?? MAX_QUEUED_SECONDS)
    )
      return;
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(new Float32Array(samples), 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.destination);
    source.connect(this.analyser);
    const start = Math.max(now + 0.02, this.nextStart);
    source.start(start);
    this.nextStart = start + buffer.duration;
    const sources = this.playing.get(id) ?? new Set<AudioBufferSourceNode>();
    sources.add(source);
    this.playing.set(id, sources);
    source.onended = (): void => {
      sources.delete(source);
      source.disconnect();
      this.finishIfDone(id);
    };
  }

  private finishIfDone(id: string): void {
    const sources = this.playing.get(id);
    if (this.ended.has(id) && (!sources || sources.size === 0)) {
      this.playing.delete(id);
      this.ended.delete(id);
      if (this.paced) {
        const played: VoiceSpeechPlayed = { type: 'played', id };
        this.ttsPort?.postMessage(played);
      }
      this.options.report({ type: 'utterance-done', id });
    }
  }
}
