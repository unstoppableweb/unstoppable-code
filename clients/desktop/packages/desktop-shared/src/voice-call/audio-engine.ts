import {
  isVoiceSpeechAudio,
  type VoiceMediaEvent,
  type VoiceSpeechAudio,
  type VoiceSpeechPlayed,
} from './media-channels';

const CONTEXT_SAMPLE_RATE = 48_000;
const MAX_QUEUED_SECONDS = 45;
const ASR_RATE = 16_000;
const ASR_FRAME = 320;
const CAPTURE_QUEUE_FRAMES = 25;

declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack; maxBufferSize?: number });
  readonly readable: ReadableStream<AudioData>;
}

interface SinkAudioContextOptions extends AudioContextOptions {
  sinkId?: { type: 'none' };
}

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
  readonly output: 'speakers' | 'stream';
  readonly report: (event: VoiceMediaEvent) => void;
  readonly maxQueuedSeconds?: number;
}

export class VoiceAudioEngine {
  readonly context: AudioContext;
  readonly destination: AudioNode;
  readonly stream: MediaStream | null;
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
  private readonly heldDropped = new Set<string>();

  constructor(private readonly options: VoiceAudioEngineOptions) {
    const contextOptions: SinkAudioContextOptions = {
      sampleRate: CONTEXT_SAMPLE_RATE,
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

  hold(): void {
    if (this.closed || this.held !== null) return;
    this.held = [];
    this.heldSamples = 0;
    this.heldDropped.clear();
  }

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
        } catch {}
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
      if (
        !this.heldDropped.has(message.id) &&
        held.some((part) => part.id === message.id && !('end' in part))
      )
        this.options.report({ type: 'held', id: message.id });
      return;
    }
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
