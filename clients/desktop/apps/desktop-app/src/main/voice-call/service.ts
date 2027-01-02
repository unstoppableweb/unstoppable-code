import {
  VOICE_CALL_PROTOCOL_VERSION,
  VoiceCallSignalRequestSchema,
  type VoiceCallCapabilities,
  type VoiceCallStartResult,
  type VoiceIceServer,
  type VoiceSpeechModels,
} from '@canopy/protocol/remote-control';
import {
  VoiceLocalRequestSchema,
  type VoiceLocalStartResult,
} from '@canopy/desktop-shared/voice-call/local-call';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import type { CallOwner, VoiceCall } from './call';
import type { VoiceMediaWindow } from './media-window';
import { voiceCallUnavailableReason, type VoiceCallConfig } from './config';
import type { SpeechModelWatcher } from './speech-model-preparer';

export interface ReplyModel {
  readonly placement: 'local' | 'cloud';
  readonly label: string;
}

export interface VoiceCallServiceDeps {
  enabled(): boolean;
  readConfig(): Promise<VoiceCallConfig>;
  prepareSpeechModels(watcher: SpeechModelWatcher): Promise<VoiceSpeechModels>;
  iceServers(): Promise<VoiceIceServer[]>;
  replyModel(): Promise<ReplyModel | null>;
  createCall(
    callId: string,
    owner: CallOwner,
    config: VoiceCallConfig,
    mode: 'phone' | 'local',
    target: VoiceChatTarget | null,
  ): VoiceCall;
  microphoneAllowed(): Promise<boolean>;
  chatWritable(target: VoiceChatTarget): Promise<boolean>;
  newId(): string;
}

export const VOICE_CALL_ERRORS = {
  invalid: 'voice_call_invalid_request',
  unavailable: 'voice_call_unavailable',
  busy: 'voice_call_busy',
  notFound: 'voice_call_not_found',
  chatUnavailable: 'voice_call_chat_unavailable',
  microphoneDenied: 'voice_call_microphone_denied',
} as const;

export class VoiceCallService {
  private call: VoiceCall | null = null;
  private phoneCall = false;

  constructor(private readonly deps: VoiceCallServiceDeps) {}

  serves(): boolean {
    return this.deps.enabled();
  }

  async handle(owner: CallOwner, raw: unknown): Promise<unknown> {
    if (!this.deps.enabled()) {
      const call = this.call;
      if (call && sameOwner(call.owner, owner)) call.end('session_closed');
      throw new Error(VOICE_CALL_ERRORS.unavailable);
    }
    const parsed = VoiceCallSignalRequestSchema.safeParse(raw);
    if (!parsed.success) throw new Error(VOICE_CALL_ERRORS.invalid);
    const request = parsed.data;
    switch (request.op) {
      case 'capabilities':
        return this.capabilities(owner);
      case 'start':
        return this.start(
          owner,
          request.callId,
          request.offer.sdp,
          request.target,
          owner.greets ? request.greeting : undefined,
        );
      case 'ice':
        this.owned(owner, request.callId).addRemoteCandidates(
          request.candidates,
        );
        return { ok: true };
      case 'control': {
        const call = this.owned(owner, request.callId);
        if (request.action === 'begin') call.begin();
        else call.control(request.action);
        return { ok: true };
      }
      case 'handoff':
        this.owned(owner, request.callId).handoff(
          request.handoffId,
          request.action,
        );
        return { ok: true };
      case 'hangup': {
        const call = this.call;
        if (
          call &&
          call.callId === request.callId &&
          sameOwner(call.owner, owner)
        )
          call.end('hangup');
        return { ok: true };
      }
    }
  }

  async handleLocal(
    owner: CallOwner,
    raw: unknown,
    endpoint: () => VoiceMediaWindow,
  ): Promise<unknown> {
    const parsed = VoiceLocalRequestSchema.safeParse(raw);
    if (!parsed.success) throw new Error(VOICE_CALL_ERRORS.invalid);
    const request = parsed.data;
    switch (request.op) {
      case 'capabilities':
        return this.capabilities(owner, 'local');
      case 'start':
        return this.startLocal(owner, endpoint, request.target);
      case 'retarget':
        this.owned(owner, request.callId).retarget(request.target);
        return { ok: true };
      case 'home-send':
        this.owned(owner, request.callId).homeSend(request.outcome);
        return { ok: true };
      case 'stop': {
        const call = this.call;
        if (
          call &&
          call.callId === request.callId &&
          sameOwner(call.owner, owner)
        )
          call.end('hangup');
        return { ok: true };
      }
      case 'control':
        this.owned(owner, request.callId).control(request.action);
        return { ok: true };
      case 'handoff':
        this.owned(owner, request.callId).handoff(
          request.handoffId,
          request.action,
        );
        return { ok: true };
    }
  }

  private async startLocal(
    owner: CallOwner,
    endpoint: () => VoiceMediaWindow,
    target: VoiceChatTarget | null,
  ): Promise<VoiceLocalStartResult> {
    const config = await this.deps.readConfig();
    const model =
      voiceCallUnavailableReason(config, 'local') === null
        ? await this.deps.replyModel()
        : null;
    if (model === null) throw new Error(VOICE_CALL_ERRORS.unavailable);
    if (!(await this.deps.microphoneAllowed()))
      throw new Error(VOICE_CALL_ERRORS.microphoneDenied);
    const current = this.call;
    if (current) {
      if (!sameOwner(current.owner, owner))
        throw new Error(VOICE_CALL_ERRORS.busy);
      current.end('replaced');
    }
    const callId = this.deps.newId();
    const call = this.deps.createCall(callId, owner, config, 'local', target);
    this.call = call;
    this.phoneCall = false;
    call.onEnded(() => {
      if (this.call === call) this.call = null;
    });
    await call.startLocal(endpoint());
    return { callId };
  }

  endPhoneCallIfOff(): void {
    if (this.phoneCall && !this.deps.enabled())
      this.call?.end('session_closed');
  }

  endAll(): void {
    this.call?.end('session_closed');
  }

  private async capabilities(
    owner: CallOwner,
    mode: 'phone' | 'local' = 'phone',
  ): Promise<VoiceCallCapabilities> {
    let config = await this.deps.readConfig();
    let configReason = voiceCallUnavailableReason(config, mode);
    let speechModels: VoiceSpeechModels | null = null;
    if (mode === 'phone' && configReason === 'speech_models_missing') {
      speechModels = await this.deps.prepareSpeechModels(watcherFor(owner));
      if (speechModels.state === 'installed') {
        speechModels = null;
        config = await this.deps.readConfig();
        configReason = voiceCallUnavailableReason(config, mode);
      } else
        configReason =
          speechModels.state === 'failed'
            ? 'speech_models_unavailable'
            : 'speech_models_downloading';
    }
    const withIce = mode === 'phone';
    const model = configReason === null ? await this.deps.replyModel() : null;
    const reason =
      configReason ??
      (model === null ? 'language_model_unavailable' : null) ??
      (this.call && !sameOwner(this.call.owner, owner) ? 'busy' : null);
    return {
      version: VOICE_CALL_PROTOCOL_VERSION,
      available: reason === null,
      ...(reason === null ? {} : { reason }),
      ...(speechModels === null ? {} : { speechModels }),
      ...(model
        ? {
            languageModel: { placement: model.placement, label: model.label },
          }
        : {}),
      iceServers:
        reason === null && withIce ? await this.deps.iceServers() : [],
      relayOnly: false,
      ...(mode === 'phone' && owner.greets
        ? { answerOnReady: true as const }
        : {}),
    };
  }

  private async start(
    owner: CallOwner,
    callId: string,
    offerSdp: string,
    target: VoiceChatTarget,
    greeting: string | undefined,
  ): Promise<VoiceCallStartResult> {
    const config = await this.deps.readConfig();
    const configReason = voiceCallUnavailableReason(config);
    if (configReason === 'speech_models_missing') {
      await this.deps.prepareSpeechModels(watcherFor(owner));
      throw new Error(VOICE_CALL_ERRORS.unavailable);
    }
    const model = configReason === null ? await this.deps.replyModel() : null;
    if (model === null) throw new Error(VOICE_CALL_ERRORS.unavailable);
    if (!(await this.deps.chatWritable(target)))
      throw new Error(VOICE_CALL_ERRORS.chatUnavailable);
    const current = this.call;
    if (current) {
      if (!sameOwner(current.owner, owner))
        throw new Error(VOICE_CALL_ERRORS.busy);
      current.end('replaced');
    }
    const call = this.deps.createCall(callId, owner, config, 'phone', target);
    this.call = call;
    this.phoneCall = true;
    call.onEnded(() => {
      if (this.call === call) this.call = null;
    });
    const sdp = await call.answer(
      offerSdp,
      await this.deps.iceServers(),
      false,
      greeting,
    );
    return {
      callId,
      answer: { type: 'answer', sdp },
      expiresAt: call.expiresAt,
    };
  }

  private owned(owner: CallOwner, callId: string): VoiceCall {
    const call = this.call;
    if (!call || call.callId !== callId || !sameOwner(call.owner, owner))
      throw new Error(VOICE_CALL_ERRORS.notFound);
    return call;
  }
}

function watcherFor(owner: CallOwner): SpeechModelWatcher {
  return {
    key: `${String(owner.bridgeId)}:${owner.controllerDeviceId}`,
    push: (event) => {
      if (owner.isAuthorized()) owner.push(event);
    },
    onGone: (listener) => owner.onGone(listener),
  };
}

function sameOwner(a: CallOwner, b: CallOwner): boolean {
  return (
    a.bridgeId === b.bridgeId && a.controllerDeviceId === b.controllerDeviceId
  );
}
