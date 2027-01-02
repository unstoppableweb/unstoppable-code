import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  UNSUPPORTED_VOICE_DICTATION_RESPONSE,
  isVoiceDictationPlatform,
} from '@canopy/desktop-shared/platform-capabilities';
import type {
  VoiceEventPayload,
  VoiceIsSupportedResponse,
} from '@canopy/desktop-shared/types';
import {
  createDaemonDictation,
  type DaemonDictation,
} from './daemon-dictation-route';

const UNSUPPORTED_VOICE_RESPONSE: VoiceIsSupportedResponse =
  UNSUPPORTED_VOICE_DICTATION_RESPONSE;

export type VoiceEventListener = (event: VoiceEventPayload) => void;

const MODEL_MISSING_REASON = 'Download the speech model to use dictation.';

async function isSpeechModelInstalled(): Promise<boolean> {
  const source = await import('./speech-model-source');
  return (await source.installedAsrModel()) !== null;
}

export class VoiceService {
  private listeners = new Set<VoiceEventListener>();
  private readonly dictation: DaemonDictation;

  constructor(create: typeof createDaemonDictation = createDaemonDictation) {
    this.dictation = create((event) => this.emit(event));
  }

  onEvent(listener: VoiceEventListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  async isSupported(): Promise<VoiceIsSupportedResponse> {
    if (!isVoiceDictationPlatform(hostPlatformOperatingSystem())) {
      return UNSUPPORTED_VOICE_RESPONSE;
    }
    return (await isSpeechModelInstalled())
      ? { supported: true }
      : {
          supported: false,
          reason: MODEL_MISSING_REASON,
          code: 'model-missing',
        };
  }

  async start(sessionId: string): Promise<void> {
    if (!isVoiceDictationPlatform(hostPlatformOperatingSystem()))
      throw new Error('Voice input unavailable');
    await this.dictation.start(sessionId);
  }

  pushAudio(sessionId: string, buffer: Buffer): void {
    this.dictation.pushAudio(sessionId, buffer);
  }

  stop(sessionId: string): void {
    this.dictation.stop(sessionId);
  }

  cancel(sessionId: string): void {
    this.dictation.cancel(sessionId);
  }

  shutdown(): void {
    this.dictation.shutdown();
  }

  private emit(event: VoiceEventPayload): void {
    this.listeners.forEach((listener) => {
      try {
        listener(event);
      } catch {}
    });
  }
}

let instance: VoiceService | null = null;

export function getVoiceService(): VoiceService {
  if (!instance) {
    instance = new VoiceService();
  }
  return instance;
}
