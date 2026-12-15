import type { VoiceCallApi } from '@canopy/desktop-shared/types';
import { VoiceAudioEngine } from '@canopy/desktop-shared/voice-call/audio-engine';
import type { VoiceMediaCommand } from '@canopy/desktop-shared/voice-call/media-channels';
import { toAppError } from '@canopy/protocol/app-errors';
import { microphoneFailureStage } from './voice-mode-state';

/** Matches the preload's `VOICE_CALL_PORTS_MESSAGE`. */
const PORTS_MESSAGE = 'canopy-voice-call-ports';

/**
 * Microphone constraints for talking with the computer out loud: the
 * platform's echo cancellation keeps the computer's own voice from its
 * speakers out of what recognition hears (the call's echo guard catches
 * what is left), with noise suppression and gain control.
 */
export const VOICE_MODE_AUDIO: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
};

export interface LocalVoiceMediaOptions {
  readonly api: Pick<VoiceCallApi, 'onMediaCommand' | 'reportMedia'>;
  /** Opens the microphone; injected in tests. */
  readonly getUserMedia?: (
    constraints: MediaStreamConstraints,
  ) => Promise<MediaStream>;
  /** Where speech plays; this computer's speakers by default. */
  readonly output?: 'speakers' | 'stream';
  /** The microphone the person chose in Settings, or null for the default. */
  readonly microphoneId?: () => Promise<string | null>;
  /** The microphone's level changed (0 to 1), while it is open. */
  readonly onLevel?: (level: number) => void;
}

/** How often the microphone's level is read for the composer's meter. */
const LEVEL_INTERVAL_MS = 80;

/**
 * Reads a microphone's loudness for the composer's level meter: the RMS of
 * its waveform, scaled so ordinary speech fills most of the meter. Its own
 * small audio graph, closed with the microphone.
 */
class LevelMeter {
  private readonly context: AudioContext;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(stream: MediaStream, report: (level: number) => void) {
    this.context = new AudioContext();
    const analyser = this.context.createAnalyser();
    analyser.fftSize = 512;
    this.context.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    this.timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      const rms = Math.sqrt(sum / samples.length);
      report(Math.min(1, rms * 6));
    }, LEVEL_INTERVAL_MS);
  }

  close(): void {
    clearInterval(this.timer);
    void this.context.close();
  }
}

/**
 * This window's side of desktop voice mode. Main tells it when to open the
 * microphone and when to stop; it plays the call's speech on this
 * computer's speakers and sends the microphone to recognition. Stopping
 * ends every track (the microphone light goes out) and closes the audio
 * context at once.
 */
export class LocalVoiceMedia {
  private engine: VoiceAudioEngine | null = null;
  private microphone: MediaStream | null = null;
  private pendingPorts: [MessagePort, MessagePort] | null = null;
  private meter: LevelMeter | null = null;
  /**
   * Bumped by every start and stop. A start that finds it changed after an
   * await was stopped or superseded meanwhile, so it releases what it
   * opened instead of leaving the microphone on with no call.
   */
  private generation = 0;
  private readonly off: () => void;
  private readonly onWindowMessage = (event: MessageEvent<unknown>): void => {
    // Only this window's own preload posts the ports.
    if (event.source !== window) return;
    const data = event.data;
    if (
      typeof data !== 'object' ||
      data === null ||
      !('type' in data) ||
      data.type !== PORTS_MESSAGE
    )
      return;
    const [asr, tts] = event.ports;
    if (!asr || !tts) return;
    if (this.engine) this.engine.attachPorts(asr, tts);
    else this.pendingPorts = [asr, tts];
  };

  constructor(private readonly options: LocalVoiceMediaOptions) {
    window.addEventListener('message', this.onWindowMessage);
    this.off = options.api.onMediaCommand((command) => this.handle(command));
  }

  /** Whether the microphone is open now. */
  get capturing(): boolean {
    return (
      this.microphone?.getAudioTracks().some((t) => t.readyState === 'live') ??
      false
    );
  }

  /** The speech output as a stream (the `stream` output, for tests). */
  get outputStream(): MediaStream | null {
    return this.engine?.stream ?? null;
  }

  /** The call's speech playing now, from 0 to 1; 0 while nothing plays. */
  outputLevel(): number {
    return this.engine?.outputLevel() ?? 0;
  }

  /** Stops audio and listens no more (the window is going away). */
  dispose(): void {
    this.stop();
    this.off();
    window.removeEventListener('message', this.onWindowMessage);
  }

  private handle(command: VoiceMediaCommand): void {
    switch (command.type) {
      case 'local-start':
        void this.start();
        return;
      case 'local-stop':
        this.stop();
        return;
      case 'flush':
        this.engine?.flush(command.epoch);
        return;
      case 'listen':
        this.engine?.setListening(command.on);
        return;
      default:
        return;
    }
  }

  private async start(): Promise<void> {
    if (this.engine) return;
    this.generation += 1;
    const generation = this.generation;
    const report = this.options.api.reportMedia;
    const getUserMedia =
      this.options.getUserMedia ??
      ((constraints: MediaStreamConstraints): Promise<MediaStream> =>
        navigator.mediaDevices.getUserMedia(constraints));
    let microphone: MediaStream;
    try {
      const deviceId = (await this.options.microphoneId?.()) ?? null;
      microphone = await getUserMedia({
        // `ideal`: a chosen microphone that was unplugged falls back to
        // the default instead of failing.
        audio:
          deviceId === null
            ? VOICE_MODE_AUDIO
            : { ...VOICE_MODE_AUDIO, deviceId: { ideal: deviceId } },
        video: false,
      });
    } catch (error) {
      if (generation === this.generation)
        report({
          type: 'failed',
          stage: microphoneFailureStage(toAppError(error)),
        });
      return;
    }
    if (generation !== this.generation) {
      for (const each of microphone.getTracks()) each.stop();
      return;
    }
    const [track] = microphone.getAudioTracks();
    if (!track) {
      for (const each of microphone.getTracks()) each.stop();
      report({ type: 'failed', stage: 'microphone' });
      return;
    }
    this.microphone = microphone;
    const onLevel = this.options.onLevel;
    if (onLevel) this.meter = new LevelMeter(microphone, onLevel);
    const engine = new VoiceAudioEngine({
      output: this.options.output ?? 'speakers',
      report,
    });
    this.engine = engine;
    if (this.pendingPorts) {
      engine.attachPorts(...this.pendingPorts);
      this.pendingPorts = null;
    }
    void engine.capture(track).catch((error: unknown) =>
      report({
        type: 'failed',
        stage: microphoneFailureStage(toAppError(error)),
      }),
    );
    await engine.resume();
    if (generation === this.generation) report({ type: 'local-started' });
  }

  private stop(): void {
    this.generation += 1;
    this.meter?.close();
    this.meter = null;
    this.options.onLevel?.(0);
    for (const track of this.microphone?.getTracks() ?? []) track.stop();
    this.microphone = null;
    const engine = this.engine;
    this.engine = null;
    this.pendingPorts = null;
    void engine?.close();
  }
}
