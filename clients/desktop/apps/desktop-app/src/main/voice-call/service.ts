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

/**
 * The voice agent model a call's replies come from, as the phone is told
 * about it.
 */
export interface ReplyModel {
  /** `local`: replies stay on this computer. `cloud`: only text leaves it. */
  readonly placement: 'local' | 'cloud';
  readonly label: string;
}

export interface VoiceCallServiceDeps {
  /** Whether phone calls are on (cheap; the hello asks it). */
  enabled(): boolean;
  readConfig(): Promise<VoiceCallConfig>;
  /**
   * Starts getting the missing speech models for a phone, unless that is
   * already running, and answers the download's progress; `watcher` hears
   * the rest (CAN-8781).
   */
  prepareSpeechModels(watcher: SpeechModelWatcher): Promise<VoiceSpeechModels>;
  /**
   * A phone call's STUN and TURN servers, with credentials the web core
   * issued (CAN-8471); none when it couldn't, so the call connects
   * directly or not at all.
   */
  iceServers(): Promise<VoiceIceServer[]>;
  /**
   * The voice agent model, or null when it cannot answer now. Phone calls
   * and voice mode share it (CAN-8781).
   */
  replyModel(): Promise<ReplyModel | null>;
  /**
   * A call for a config whose speech models are present: a phone call, or
   * with `local` desktop voice mode. Both talk with the voice agent in core
   * for `target`, as the call's own caller.
   */
  createCall(
    callId: string,
    owner: CallOwner,
    config: VoiceCallConfig,
    mode: 'phone' | 'local',
    /** The phone's chosen chat, or voice mode's (null on Home). */
    target: VoiceChatTarget | null,
  ): VoiceCall;
  /**
   * Desktop voice mode: whether this computer may use its microphone
   * (asking the person once when it has not decided).
   */
  microphoneAllowed(): Promise<boolean>;
  /**
   * Phone calls: whether the phone's chosen chat is open and takes voice
   * turns (present, not read-only, a chat), checked before the call
   * connects (CAN-8781).
   */
  chatWritable(target: VoiceChatTarget): Promise<boolean>;
  newId(): string;
}

/** Refusals the phone reads (`Error.message`). */
export const VOICE_CALL_ERRORS = {
  invalid: 'voice_call_invalid_request',
  unavailable: 'voice_call_unavailable',
  busy: 'voice_call_busy',
  notFound: 'voice_call_not_found',
  /** The phone's chosen chat is gone, read-only or not a chat. */
  chatUnavailable: 'voice_call_chat_unavailable',
  microphoneDenied: 'voice_call_microphone_denied',
} as const;

/**
 * Serves `voice-call:signal` for paired phones and web Remote Control
 * (CAN-8620), which place the same calls. One call at a time on this
 * computer, owned by the session that started it: every later
 * operation must come from that same session, and the call ends when that
 * session ends or loses its pairing. A second start from the same session
 * replaces its call; another session is told the computer is busy.
 */
export class VoiceCallService {
  private call: VoiceCall | null = null;
  /** Whether the call is a paired phone's (not desktop voice mode). */
  private phoneCall = false;

  constructor(private readonly deps: VoiceCallServiceDeps) {}

  /** Whether this computer announces calls to phones now. */
  serves(): boolean {
    return this.deps.enabled();
  }

  async handle(owner: CallOwner, raw: unknown): Promise<unknown> {
    if (!this.deps.enabled()) {
      // Calls turned off: the hello stops announcing them, and a call this
      // phone still has ends.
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
          // Only a call this computer offered answerOnReady to holds a
          // greeting; a browser's opens quietly whatever it sends.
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

  /**
   * Serves `voice-call:local` for one of this computer's own windows:
   * voice mode in a chat composer (CAN-8468), with the same speech and
   * voice agent as a phone call but this computer's microphone and
   * speakers. It shares the one-call limit with
   * phone calls, so one voice session runs at a time across the app.
   */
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
        // No phone, so no ICE servers or TURN credentials.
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
    // No await from here to `this.call = call`: a start that overlaps this
    // one (the permission prompt can wait a long time) sees this call and
    // replaces it or is refused, instead of orphaning it.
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

  /**
   * Ends a paired phone's call once phone calls are off (a flag changed);
   * the hello stops announcing them and every later request is refused.
   */
  endPhoneCallIfOff(): void {
    if (this.phoneCall && !this.deps.enabled())
      this.call?.end('session_closed');
  }

  /** Ends the call, if any (shutdown). */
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
        // Finished while this phone asked.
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
      // Forcing relays was a development setting; a phone can still force
      // them on its side.
      relayOnly: false,
      // A phone's call can ring until its greeting is ready to play. Not a
      // browser's: it opens quietly, and an older web client refuses
      // fields it doesn't know.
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
      // The phone asks for capabilities first; one that didn't still gets
      // the download and its progress, and starts again once it's done.
      await this.deps.prepareSpeechModels(watcherFor(owner));
      throw new Error(VOICE_CALL_ERRORS.unavailable);
    }
    const model = configReason === null ? await this.deps.replyModel() : null;
    if (model === null) throw new Error(VOICE_CALL_ERRORS.unavailable);
    // A chat the call can't talk to refuses the call now, not on its first
    // turn.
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

/** A phone session, as the speech model download's progress reaches it. */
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
