import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  UNSUPPORTED_VOICE_DICTATION_RESPONSE,
  isVoiceDictationPlatform,
} from '@canopy/desktop-shared/platform-capabilities';
import type {
  VoiceEventPayload,
  VoiceIsSupportedResponse,
} from '@canopy/desktop-shared/types';
import type { AsrModelFiles } from '../voice-call/config';
import { forkDictationWorker } from '../voice-call/speech-host';
import { MoonshineDictation } from './moonshine-dictation';

const UNSUPPORTED_VOICE_RESPONSE: VoiceIsSupportedResponse =
  UNSUPPORTED_VOICE_DICTATION_RESPONSE;

export type VoiceEventListener = (event: VoiceEventPayload) => void;

const MODEL_MISSING_REASON = 'Download the speech model to use dictation.';

async function installedAsrModel(): Promise<AsrModelFiles | null> {
  const source = await import('./speech-model-source');
  return source.installedAsrModel();
}

export class VoiceService {
  private listeners = new Set<VoiceEventListener>();
  private speechWorker: MoonshineDictation | null = null;
  private pendingStartIds = new Set<string>();
  private abortedStartIds = new Set<string>();
  private stoppedStartIds = new Set<string>();
  private workerSessions = new Map<string, { stopping: boolean }>();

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
    return (await installedAsrModel())
      ? { supported: true }
      : {
          supported: false,
          reason: MODEL_MISSING_REASON,
          code: 'model-missing',
        };
  }

  private dictation(): MoonshineDictation {
    this.speechWorker ??= new MoonshineDictation({
      resolveModel: installedAsrModel,
      fork: forkDictationWorker,
      emit: (event): void => {
        if (event.type === 'stopped' || event.type === 'error')
          this.workerSessions.delete(event.sessionId);
        this.emit(event);
      },
    });
    return this.speechWorker;
  }

  async start(sessionId: string): Promise<void> {
    if (!isVoiceDictationPlatform(hostPlatformOperatingSystem()))
      throw new Error('Voice input unavailable');
    if ([...this.workerSessions.values()].some((session) => !session.stopping))
      throw new Error('Voice session already active');
    if (this.pendingStartIds.size > 0) {
      throw new Error('Voice session already active');
    }
    this.pendingStartIds.add(sessionId);
    try {
      this.workerSessions.set(sessionId, { stopping: false });
      try {
        await this.dictation().start(sessionId);
        if (this.abortedStartIds.has(sessionId)) {
          this.speechWorker?.cancel(sessionId);
          this.workerSessions.delete(sessionId);
        } else if (this.stoppedStartIds.has(sessionId)) {
          this.stop(sessionId);
        }
      } catch (error) {
        this.workerSessions.delete(sessionId);
        throw error;
      }
    } finally {
      this.pendingStartIds.delete(sessionId);
      this.abortedStartIds.delete(sessionId);
      this.stoppedStartIds.delete(sessionId);
    }
  }

  pushAudio(sessionId: string, buffer: Buffer): void {
    if (this.workerSessions.has(sessionId))
      this.speechWorker?.pushAudio(sessionId, buffer);
  }

  stop(sessionId: string): void {
    if (this.pendingStartIds.has(sessionId))
      this.stoppedStartIds.add(sessionId);
    const worker = this.workerSessions.get(sessionId);
    if (!worker) return;
    worker.stopping = true;
    this.speechWorker?.stop(sessionId);
  }

  cancel(sessionId: string): void {
    if (this.pendingStartIds.delete(sessionId)) {
      this.abortedStartIds.add(sessionId);
      this.stoppedStartIds.delete(sessionId);
    }
    if (this.workerSessions.delete(sessionId))
      this.speechWorker?.cancel(sessionId);
  }

  shutdown(): void {
    this.speechWorker?.shutdown();
    this.workerSessions.clear();
    this.stoppedStartIds.clear();
    this.pendingStartIds.forEach((pending) => {
      this.abortedStartIds.add(pending);
    });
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
