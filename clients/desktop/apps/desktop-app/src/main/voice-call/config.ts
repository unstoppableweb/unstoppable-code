import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import type {
  VoiceCallUnavailableReason,
  VoiceIceServer,
} from '@canopy/protocol/remote-control';

/**
 * Voice call settings. Phone calls are development-only and keep their own
 * gate under CAN-8312: an unpackaged build serves them only when
 * `<BRAND>_VOICE_CALL_DEV=1`. Voice mode in the chat composers (CAN-8468)
 * runs with the voice flag instead (`voiceFeaturesEnabled`), packaged
 * builds included. Both speak and listen with the managed,
 * verified speech models (CAN-8467): the recognition model Linux dictation
 * shares and the voices read aloud uses, in the chosen voice. Replies come
 * from the configured small-tasks model through normal helper routing
 * (`provider-language-model.ts`), not from here.
 *
 * | Suffix (`<BRAND>_…`)          | Meaning                                         |
 * | ----------------------------- | ----------------------------------------------- |
 * | `VOICE_CALL_DEV`              | `1` turns phone calls on (unpackaged builds)    |
 * | `VOICE_CALL_ICE_URLS`         | comma-separated `stun:`/`turn:`/`turns:` URLs   |
 * | `VOICE_CALL_TURN_SECRET`      | coturn `static-auth-secret` (REST credentials)  |
 * | `VOICE_CALL_TURN_USERNAME`    | static TURN user (local test servers only)      |
 * | `VOICE_CALL_TURN_CREDENTIAL`  | static TURN password (local test servers only)  |
 * | `VOICE_CALL_RELAY_ONLY`       | `1` forces relay candidates (TURN test)         |
 */
export const VOICE_CALL_ENV = {
  enabled: 'VOICE_CALL_DEV',
  iceUrls: 'VOICE_CALL_ICE_URLS',
  turnSecret: 'VOICE_CALL_TURN_SECRET',
  turnUsername: 'VOICE_CALL_TURN_USERNAME',
  turnCredential: 'VOICE_CALL_TURN_CREDENTIAL',
  relayOnly: 'VOICE_CALL_RELAY_ONLY',
} as const;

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
export interface TtsModelFiles {
  readonly root: string;
  /** A Kokoro voice id such as `af_heart`, never a path. */
  readonly voice: string;
  /** A multiple of the voice's normal pace; absent means 1. */
  readonly speed?: number;
}

export interface TurnSettings {
  readonly urls: readonly string[];
  readonly secret?: string;
  readonly username?: string;
  readonly credential?: string;
}

export interface VoiceCallConfig {
  /** Phone calls are switched on (CAN-8312's development gate). */
  readonly enabled: boolean;
  /** Voice mode runs (the voice flag, CAN-8468). */
  readonly localEnabled: boolean;
  readonly asr: AsrModelFiles | null;
  readonly tts: TtsModelFiles | null;
  readonly stunUrls: readonly string[];
  readonly turn: TurnSettings | null;
  readonly relayOnly: boolean;
}

export interface VoiceCallConfigInput {
  readonly env: Record<string, string | undefined>;
  readonly isPackaged: boolean;
  /** Whether voice mode runs. */
  readonly localEnabled: boolean;
  /** The installed speech models, null where one is not installed. */
  readonly models: () => Promise<{
    readonly asr: AsrModelFiles | null;
    readonly tts: TtsModelFiles | null;
  }>;
}

/**
 * Whether phone calls are switched on: an unpackaged build with
 * `<BRAND>_VOICE_CALL_DEV=1`. Cheap and synchronous, for the hello.
 */
export function voiceCallEnabled(
  env: Record<string, string | undefined>,
  isPackaged: boolean,
): boolean {
  return (
    !isPackaged && getBrandEnv(env, VOICE_CALL_ENV.enabled)?.trim() === '1'
  );
}

const ICE_URL = /^(stun|turn|turns):[^\s,]{1,250}$/u;

function iceUrls(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter((url) => ICE_URL.test(url))
    .slice(0, 4);
}

export async function resolveVoiceCallConfig(
  input: VoiceCallConfigInput,
): Promise<VoiceCallConfig> {
  const { env } = input;
  const read = (suffix: string): string | undefined =>
    getBrandEnv(env, suffix)?.trim();
  const enabled = voiceCallEnabled(env, input.isPackaged);
  const { asr, tts } = await input.models();
  const urls = iceUrls(read(VOICE_CALL_ENV.iceUrls));
  const turnUrls = urls.filter((url) => !url.startsWith('stun:'));
  const secret = read(VOICE_CALL_ENV.turnSecret);
  const username = read(VOICE_CALL_ENV.turnUsername);
  const credential = read(VOICE_CALL_ENV.turnCredential);
  return {
    enabled,
    localEnabled: input.localEnabled,
    asr,
    tts,
    stunUrls: urls.filter((url) => url.startsWith('stun:')),
    turn:
      turnUrls.length === 0
        ? null
        : {
            urls: turnUrls,
            ...(secret ? { secret } : {}),
            ...(username && credential ? { username, credential } : {}),
          },
    relayOnly: read(VOICE_CALL_ENV.relayOnly) === '1',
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

/** ICE servers without TURN credentials, which are minted per call. */
export function stunServers(config: VoiceCallConfig): VoiceIceServer[] {
  return config.stunUrls.length === 0 ? [] : [{ urls: [...config.stunUrls] }];
}
