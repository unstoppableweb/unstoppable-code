import type { CloudSpeechModelId } from '@canopy/protocol/canopy-core';
import type { VoiceCallUnavailableReason } from '@canopy/protocol/remote-control';

/**
 * Voice call settings. Phone calls run with the phone call flag
 * (CAN-8781, `phoneVoiceCallsEnabled`); voice mode in the chat composers
 * (CAN-8468) everywhere but Linux.
 * Both speak and listen with the managed,
 * verified speech models (CAN-8467): the recognition model Linux dictation
 * shares and the voices read aloud uses, in the chosen voice, and talk with
 * the voice agent in core (CAN-8468, CAN-8781), whose model runs through
 * normal helper routing (`provider-language-model.ts`), not from here.
 * A phone call's ICE servers come from the web core per call
 * (`turn-credential-cache.ts`, CAN-8471); this computer never holds the
 * TURN secret.
 */

/** Moonshine Voice English streaming model sizes. */
export type AsrModelSize = 'tiny' | 'small' | 'medium';

/**
 * A Moonshine Voice English streaming model folder and its size, which the
 * folder can't tell: every size uses the same file names. The worker asks
 * the Moonshine module which files the model needs and reads them from
 * `root`.
 */
export interface AsrModelFiles {
  readonly root: string;
  readonly model: AsrModelSize;
}

/**
 * A Moonshine Voice synthesis folder and the Kokoro voice to speak with. The
 * worker asks the Moonshine module which files the voice needs and reads
 * them from `root`.
 */
export interface LocalTtsFiles {
  readonly kind: 'local';
  readonly root: string;
  /** A Kokoro voice id such as `af_heart`, never a path. */
  readonly voice: string;
  /** A multiple of the voice's normal pace; absent means 1. */
  readonly speed?: number;
}

/**
 * The paid cloud voice (`core.voice.speech.synthesize`): the worker asks main
 * for each phrase and falls back to the local voice for the rest of the
 * session when main says so. `local` is the local voice to fall back to, or
 * null when its files are not installed (read aloud downloads them on a
 * fallback and sends them with `local-voices`).
 */
export interface CloudTtsConfig {
  readonly kind: 'cloud';
  readonly modelId: CloudSpeechModelId;
  /** A catalog voice id such as `el_bella`. */
  readonly voiceId: string;
  /** The chosen speed; main clamps it to the model's steps per request. */
  readonly speed?: number;
  readonly local: LocalTtsFiles | null;
}

/** What synthesis speaks with: the local voice, or the cloud voice. */
export type TtsModelFiles = LocalTtsFiles | CloudTtsConfig;

/** The local voice a synthesis config speaks with, or falls back to. */
export function localTtsFiles(files: TtsModelFiles): LocalTtsFiles | null {
  return files.kind === 'local' ? files : files.local;
}

export interface VoiceCallConfig {
  /** Phone calls are on (the phone call flag, CAN-8781). */
  readonly enabled: boolean;
  /** Voice mode runs (not on Linux yet, CAN-8468). */
  readonly localEnabled: boolean;
  readonly asr: AsrModelFiles | null;
  readonly tts: TtsModelFiles | null;
}

export interface VoiceCallConfigInput {
  /** Whether phone calls are on. */
  readonly enabled: boolean;
  /** Whether voice mode runs. */
  readonly localEnabled: boolean;
  /** The installed speech models, null where one is not installed. */
  readonly models: () => Promise<{
    readonly asr: AsrModelFiles | null;
    readonly tts: TtsModelFiles | null;
  }>;
}

export async function resolveVoiceCallConfig(
  input: VoiceCallConfigInput,
): Promise<VoiceCallConfig> {
  const { asr, tts } = await input.models();
  return {
    enabled: input.enabled,
    localEnabled: input.localEnabled,
    asr,
    tts,
  };
}

/**
 * Why calls are unavailable, or null when they can start: a phone's call,
 * or `local` for voice mode.
 */
export function voiceCallUnavailableReason(
  config: VoiceCallConfig,
  mode: 'phone' | 'local' = 'phone',
): VoiceCallUnavailableReason | null {
  if (!(mode === 'local' ? config.localEnabled : config.enabled))
    return 'disabled';
  if (config.asr === null || config.tts === null)
    return 'speech_models_missing';
  return null;
}
