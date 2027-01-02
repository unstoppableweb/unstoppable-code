import type {
  CloudSpeechModelId,
  VoiceChatTarget,
  VoiceModelStatus,
  VoiceSpeechUnavailableReason,
} from '@canopy/protocol/canopy-core';
import type {
  VoiceCallCapabilities,
  VoiceCallEvent,
  VoiceCallSignalRequest,
  VoiceCallStartResult,
  VoiceIceCandidate,
} from '@canopy/protocol/remote-control';
import type { Unsubscribe } from '../events/domain-events';

export type ReadAloudTurnState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'preparing'; readonly percent: number | null }
  | { readonly phase: 'loading' }
  | { readonly phase: 'playing' }
  | { readonly phase: 'failed'; readonly message: string };

export interface ReadAloudSnapshot {
  readonly key: string | null;
  readonly state: ReadAloudTurnState;
}

export interface ReadAloudOptions {
  readonly chat?: VoiceChatTarget;
}

export type CloudVoiceFallbackReason =
  | Extract<VoiceSpeechUnavailableReason, 'unfunded' | 'policy_blocked'>
  | 'payer_unknown'
  | 'unavailable';

export interface ReadAloudNotice {
  readonly notice: 'cloud_voice_fallback';
  readonly reason: CloudVoiceFallbackReason;
}

export type CloudSpeechFunding = 'funded' | 'unfunded' | 'unknown';

export interface CloudSpeechClient {
  status(): Promise<{ readonly available: boolean }>;
  funding(): Promise<CloudSpeechFunding>;
  subscribe(listener: () => void): Unsubscribe;
}

export interface VoicePreferences {
  readonly voice: string;
  readonly speed: number;
  readonly speechModel: 'local' | CloudSpeechModelId;
  readonly cloudVoice: string;
  readonly agentModel: string | null;
  readonly handoffAsksFirst: boolean;
  readonly microphoneId: string | null;
}

export interface VoiceChoiceOption {
  readonly id: string;
  readonly label: string;
}

export interface VoiceChoiceGroup {
  readonly label: string;
  readonly options: readonly VoiceChoiceOption[];
}

export interface VoiceAgentModelChoices {
  readonly groups: readonly VoiceChoiceGroup[];
  readonly unavailable:
    | (VoiceChoiceOption & { readonly localModel: boolean })
    | null;
}

export type VoiceModePhase =
  | 'idle'
  | 'preparing'
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted';

export interface VoiceModeSnapshot {
  readonly key: string | null;
  readonly phase: VoiceModePhase;
  readonly percent: number | null;
  readonly liveText: string;
  readonly failure: string | null;
  readonly failureKey: string | null;
  readonly agentText: string;
  readonly startedAt: number | null;
  readonly proposal: VoiceModeProposal | null;
  readonly handoffWorking: boolean;
}

export interface VoiceModeProposal {
  readonly handoffId: string;
  readonly title: string;
  readonly request?: string;
}

export const IDLE_VOICE_MODE_SNAPSHOT: VoiceModeSnapshot = Object.freeze({
  key: null,
  phase: 'idle',
  percent: null,
  liveText: '',
  failure: null,
  failureKey: null,
  agentText: '',
  startedAt: null,
  proposal: null,
  handoffWorking: false,
});

export interface VoiceModeComposer {
  readonly key: string;
  readonly target: VoiceChatTarget | null;
}

export interface VoiceModeSession {
  snapshot(): VoiceModeSnapshot;
  subscribe(listener: () => void): Unsubscribe;
  level(): number;
  outputLevel(): number;
  answerProposal(send: boolean): Promise<boolean>;
  dismissFailure(): void;
  attach(composer: VoiceModeComposer): Unsubscribe;
  start(composer: VoiceModeComposer): void;
  stop(): void;
  setMuted(muted: boolean): void;
  interrupt(): void;
  onHomeTurn(listener: (text: string) => void): Unsubscribe;
  continueInNextChat(): void;
  reportHomeSend(outcome: 'started' | 'blocked'): void;
}

export interface VoiceModeClient extends VoiceModeSession {
  offers(target: VoiceChatTarget | null): boolean;
  subscribeOffers(listener: () => void): Unsubscribe;
}

export interface VoiceCallChannelClient {
  supported(): boolean;
  capabilities(): Promise<VoiceCallCapabilities>;
  start(
    request: Omit<Extract<VoiceCallSignalRequest, { op: 'start' }>, 'op'>,
  ): Promise<VoiceCallStartResult>;
  addIce(
    callId: string,
    candidates: readonly VoiceIceCandidate[],
  ): Promise<void>;
  control(
    callId: string,
    action: Extract<VoiceCallSignalRequest, { op: 'control' }>['action'],
  ): Promise<void>;
  handoff(
    callId: string,
    handoffId: string,
    action: Extract<VoiceCallSignalRequest, { op: 'handoff' }>['action'],
  ): Promise<void>;
  hangup(callId: string): Promise<void>;
  onEvent(listener: (event: VoiceCallEvent) => void): Unsubscribe;
}

export interface VoiceFeaturesClient {
  enabled(): boolean;
  subscribeEnabled(listener: () => void): Unsubscribe;
  readonly readAloud: {
    snapshot(): ReadAloudSnapshot;
    subscribe(listener: () => void): Unsubscribe;
    toggle(
      key: string,
      text: string | readonly string[],
      options?: ReadAloudOptions,
    ): void;
    onNotice?(listener: (notice: ReadAloudNotice) => void): Unsubscribe;
  };
  readonly cloudSpeech?: CloudSpeechClient;
  readonly voiceMode: VoiceModeSession;
  microphones(): Promise<readonly VoiceChoiceOption[]>;
  agentModels(saved: string | null): Promise<VoiceAgentModelChoices>;
  readonly model: {
    status(): Promise<VoiceModelStatus>;
    install(): Promise<VoiceModelStatus>;
    cancel(): Promise<VoiceModelStatus>;
    remove(): Promise<VoiceModelStatus>;
  };
  readonly preferences: {
    get(): Promise<VoicePreferences>;
    set(patch: Partial<VoicePreferences>): Promise<void>;
  };
}
