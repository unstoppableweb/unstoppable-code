import type {
  CloudSpeechClient,
  CloudSpeechFunding,
  ReadAloudNotice,
  ReadAloudOptions,
  ReadAloudSnapshot,
  ReadAloudTurnState,
  VoiceFeaturesClient,
  VoiceModeClient,
  VoicePreferences,
} from '@canopy/app-core/client';
import {
  joinShortUtterances,
  toSpokenUtterances,
  toSpokenUtterancesOfParts,
} from '@canopy/app-core/conversation';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CLOUD_SPEECH_MODELS } from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  DEFAULT_VOICE_ID,
  DEFAULT_VOICE_SPEAKING_SPEED,
} from '@canopy/protocol/preferences';
import {
  getModelDisplayName,
  isOllamaModel,
  type NativeAiCreditsAvailability,
  type VoiceApi,
  type VoiceCallApi,
} from '@canopy/desktop-shared/types';
import { groupsOffer, modelGroups } from '@/lib/settings-model-groups';
import { createDesktopVoiceMode } from './desktop-voice-mode';
import { createVoiceModeCues } from '@canopy/ui-app/voice/voice-mode-cues';
import { VoiceAudioEngine } from '@canopy/desktop-shared/voice-call/audio-engine';
import {
  READ_ALOUD_PORT_MESSAGE,
  type ReadAloudEvent,
  type ReadAloudFailure,
} from '@canopy/desktop-shared/voice-call/read-aloud';

const IDLE: ReadAloudTurnState = { phase: 'idle' };

export function readAloudFailureMessage(
  reason: ReadAloudFailure,
  detail: string | undefined,
): string {
  switch (reason) {
    case 'disabled':
      return 'Read aloud is off.';
    case 'download_failed':
      return detail
        ? `Couldn't get the voice ready. ${detail}`
        : "Couldn't get the voice ready. Try again.";
    case 'engine_failed':
      return "Couldn't read this aloud. Try again.";
  }
}

interface Player {
  readonly sessionId: string;
  close(): void;
}

export function cloudSpeechFunding(
  availability: NativeAiCreditsAvailability,
): CloudSpeechFunding {
  if (availability.inconclusive === true) return 'unknown';
  if (availability.personalEligible || availability.orgSpendable)
    return 'funded';
  return availability.inOrg ? 'unknown' : 'unfunded';
}

export interface DesktopCloudSpeechDeps {
  readonly api: Pick<CloudSpeechClient, 'status'>;
  loadCredits(): Promise<NativeAiCreditsAvailability>;
  subscribe(listener: () => void): () => void;
}

export function createDesktopCloudSpeech(
  deps: DesktopCloudSpeechDeps,
): CloudSpeechClient {
  return {
    status: () => deps.api.status(),
    funding: async () => cloudSpeechFunding(await deps.loadCredits()),
    subscribe: (listener) => deps.subscribe(listener),
  };
}

export interface DesktopVoiceFeaturesDeps {
  readonly api: Pick<VoiceApi, 'readAloud' | 'voiceModel' | 'speechModel'>;
  readonly cloudSpeech?: DesktopCloudSpeechDeps;
  readonly voiceCall: VoiceCallApi;
  listMicrophones?(): Promise<readonly MediaDeviceInfo[]>;
  loadPreferences(): Promise<PreferencesData>;
  savePreferences(patch: Partial<PreferencesData>): Promise<unknown>;
  newSessionId(): string;
  createPlayer?(
    sessionId: string,
    lastId: string,
    onPlayed: () => void,
  ): Player;
}

function createSpeakerPlayer(
  sessionId: string,
  lastId: string,
  onPlayed: () => void,
): Player {
  let engine: VoiceAudioEngine | null = null;
  let closed = false;
  const onMessage = (event: MessageEvent<unknown>): void => {
    if (event.source !== window || closed) return;
    const data = event.data;
    if (
      typeof data !== 'object' ||
      data === null ||
      !('type' in data) ||
      data.type !== READ_ALOUD_PORT_MESSAGE ||
      !('sessionId' in data) ||
      data.sessionId !== sessionId
    )
      return;
    const [port] = event.ports;
    if (!port || engine) return;
    engine = new VoiceAudioEngine({
      output: 'speakers',
      maxQueuedSeconds: Number.POSITIVE_INFINITY,
      report: (report): void => {
        if (report.type === 'utterance-done' && report.id === lastId)
          onPlayed();
      },
    });
    engine.attachSpeech(port);
    void engine.resume();
  };
  window.addEventListener('message', onMessage);
  return {
    sessionId,
    close(): void {
      if (closed) return;
      closed = true;
      window.removeEventListener('message', onMessage);
      void engine?.close();
      engine = null;
    },
  };
}

export function createDesktopVoiceFeatures(
  deps: DesktopVoiceFeaturesDeps,
): VoiceFeaturesClient {
  const listeners = new Set<() => void>();
  let snapshot: ReadAloudSnapshot = { key: null, state: IDLE };
  const baseVoiceMode = createDesktopVoiceMode({
    api: deps.voiceCall,
    models: deps.api,
    microphoneId: async () =>
      (await deps.loadPreferences()).voiceMicrophoneDeviceId ?? null,
    cues: createVoiceModeCues(reportClientAppError),
  });
  const voiceMode: VoiceFeaturesClient['voiceMode'] = {
    ...baseVoiceMode,
    start: (composer) => {
      stop();
      baseVoiceMode.start(composer);
    },
  };
  let session: { readonly id: string; readonly player: Player } | null = null;
  let unsubscribeEvents: (() => void) | null = null;
  const noticeListeners = new Set<(notice: ReadAloudNotice) => void>();

  const publish = (next: ReadAloudSnapshot): void => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const endSession = (state: ReadAloudTurnState): void => {
    const ending = session;
    session = null;
    ending?.player.close();
    publish(
      state.phase === 'idle'
        ? { key: null, state: IDLE }
        : { key: snapshot.key, state },
    );
  };

  const onEvent = (event: ReadAloudEvent): void => {
    if (event.type === 'notice') {
      if (event.sessionId !== session?.id) return;
      const notice: ReadAloudNotice = {
        notice: event.notice,
        reason: event.reason,
      };
      for (const listener of noticeListeners) listener(notice);
      return;
    }
    if (event.type !== 'state' || event.sessionId !== session?.id) return;
    const key = snapshot.key;
    switch (event.state) {
      case 'preparing': {
        const progress = event.progress;
        const percent =
          progress && progress.totalBytes > 0
            ? Math.min(
                100,
                Math.floor(
                  (progress.receivedBytes / progress.totalBytes) * 100,
                ),
              )
            : null;
        publish({ key, state: { phase: 'preparing', percent } });
        return;
      }
      case 'loading':
        publish({ key, state: { phase: 'loading' } });
        return;
      case 'playing':
        publish({ key, state: { phase: 'playing' } });
        return;
      case 'finished':
      case 'stopped':
        endSession(IDLE);
        return;
      case 'failed':
        endSession({
          phase: 'failed',
          message: readAloudFailureMessage(event.reason, event.message),
        });
        return;
    }
  };

  const ensureEvents = (): void => {
    unsubscribeEvents ??= deps.api.readAloud.onEvent(onEvent);
  };

  const stop = (): void => {
    const current = session;
    if (!current) return;
    endSession(IDLE);
    void deps.api.readAloud.stop(current.id);
  };

  const start = (
    key: string,
    text: string | readonly string[],
    chat: ReadAloudOptions['chat'],
  ): void => {
    const sentences = joinShortUtterances(
      typeof text === 'string'
        ? toSpokenUtterances(text)
        : toSpokenUtterancesOfParts(text),
    );
    if (sentences.length === 0) return;
    stop();
    voiceMode.stop();
    ensureEvents();
    const id = deps.newSessionId();
    const lastId = `${id}-${sentences.length - 1}`;
    const onPlayed = (): void => {
      if (session?.id !== id) return;
      endSession(IDLE);
      void deps.api.readAloud.played(id);
    };
    const player = deps.createPlayer
      ? deps.createPlayer(id, lastId, onPlayed)
      : createSpeakerPlayer(id, lastId, onPlayed);
    session = { id, player };
    publish({ key, state: { phase: 'loading' } });
    deps.api.readAloud
      .start({ sessionId: id, sentences, ...(chat ? { chat } : {}) })
      .catch((error) => {
        reportClientAppError(error);
        if (session?.id === id)
          endSession({
            phase: 'failed',
            message: readAloudFailureMessage('engine_failed', undefined),
          });
      });
  };

  return {
    enabled: () => true,
    subscribeEnabled: () => () => undefined,
    readAloud: {
      snapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return (): void => {
          listeners.delete(listener);
        };
      },
      toggle(key, text, options) {
        const playing =
          snapshot.key === key &&
          session !== null &&
          snapshot.state.phase !== 'idle' &&
          snapshot.state.phase !== 'failed';
        if (playing) stop();
        else start(key, text, options?.chat);
      },
      onNotice(listener) {
        ensureEvents();
        noticeListeners.add(listener);
        return (): void => {
          noticeListeners.delete(listener);
        };
      },
    },
    ...(deps.cloudSpeech
      ? { cloudSpeech: createDesktopCloudSpeech(deps.cloudSpeech) }
      : {}),
    voiceMode,
    async microphones() {
      const devices = await (deps.listMicrophones
        ? deps.listMicrophones()
        : navigator.mediaDevices.enumerateDevices());
      return devices
        .filter(
          (device) =>
            device.kind === 'audioinput' &&
            device.deviceId !== '' &&
            device.deviceId !== 'default' &&
            device.deviceId !== 'communications',
        )
        .map((device, index) => ({
          id: device.deviceId,
          label: device.label || `Microphone ${index + 1}`,
        }));
    },
    agentModels(saved) {
      const groups = modelGroups({ includeOllama: true });
      return Promise.resolve({
        groups: groups.map((group) => ({
          label: group.label,
          options: group.options.map((option) => ({
            id: option.value,
            label: option.label,
          })),
        })),
        unavailable:
          saved === null || groupsOffer(groups, saved)
            ? null
            : {
                id: saved,
                label: getModelDisplayName(saved),
                localModel: isOllamaModel(saved),
              },
      });
    },
    model: {
      status: () => deps.api.voiceModel.status(),
      install: () => deps.api.voiceModel.install(),
      cancel: () => deps.api.voiceModel.cancel(),
      remove: () => deps.api.voiceModel.remove(),
    },
    preferences: {
      async get(): Promise<VoicePreferences> {
        const preferences = await deps.loadPreferences();
        return {
          voice: preferences.voiceReadAloudVoice ?? DEFAULT_VOICE_ID,
          speed: preferences.voiceSpeakingSpeed ?? DEFAULT_VOICE_SPEAKING_SPEED,
          speechModel: preferences.voiceSpeechModel ?? 'local',
          cloudVoice:
            preferences.voiceCloudVoice ??
            CLOUD_SPEECH_MODELS[0].defaultVoiceId,
          agentModel: preferences.voiceAgentModel ?? null,
          handoffAsksFirst: preferences.voiceHandoffAsksFirst === true,
          microphoneId: preferences.voiceMicrophoneDeviceId ?? null,
        };
      },
      async set(patch): Promise<void> {
        await deps.savePreferences({
          ...(patch.voice !== undefined
            ? { voiceReadAloudVoice: patch.voice }
            : {}),
          ...(patch.speed !== undefined
            ? { voiceSpeakingSpeed: patch.speed }
            : {}),
          ...(patch.speechModel !== undefined
            ? { voiceSpeechModel: patch.speechModel }
            : {}),
          ...(patch.cloudVoice !== undefined
            ? { voiceCloudVoice: patch.cloudVoice }
            : {}),
          ...(patch.agentModel !== undefined
            ? { voiceAgentModel: patch.agentModel ?? undefined }
            : {}),
          ...(patch.handoffAsksFirst !== undefined
            ? { voiceHandoffAsksFirst: patch.handoffAsksFirst }
            : {}),
          ...(patch.microphoneId !== undefined
            ? { voiceMicrophoneDeviceId: patch.microphoneId ?? undefined }
            : {}),
        });
      },
    },
  };
}

export function createDesktopVoiceModeClient(
  features: VoiceFeaturesClient,
  available: boolean,
): VoiceModeClient {
  return {
    ...features.voiceMode,
    offers: (): boolean => available && features.enabled(),
    subscribeOffers: (listener) => features.subscribeEnabled(listener),
  };
}
