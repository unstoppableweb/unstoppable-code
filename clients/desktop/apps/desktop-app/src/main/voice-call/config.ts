import type { CloudSpeechModelId } from '@canopy/protocol/canopy-core';
import type { VoiceCallUnavailableReason } from '@canopy/protocol/remote-control';

export type AsrModelSize = 'tiny' | 'small' | 'medium';

export interface AsrModelFiles {
  readonly root: string;
  readonly model: AsrModelSize;
}

export interface LocalTtsFiles {
  readonly kind: 'local';
  readonly root: string;
  readonly voice: string;
  readonly speed?: number;
}

export interface CloudTtsConfig {
  readonly kind: 'cloud';
  readonly modelId: CloudSpeechModelId;
  readonly voiceId: string;
  readonly speed?: number;
  readonly local: LocalTtsFiles | null;
}

export type TtsModelFiles = LocalTtsFiles | CloudTtsConfig;

export function localTtsFiles(files: TtsModelFiles): LocalTtsFiles | null {
  return files.kind === 'local' ? files : files.local;
}

export interface VoiceCallConfig {
  readonly enabled: boolean;
  readonly localEnabled: boolean;
  readonly asr: AsrModelFiles | null;
  readonly tts: TtsModelFiles | null;
}

export interface VoiceCallConfigInput {
  readonly enabled: boolean;
  readonly localEnabled: boolean;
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
