import {
  VOICE_CALL_PROTOCOL_VERSION,
  VoiceCallSignalRequestSchema,
  type VoiceCallCapabilities,
  type VoiceCallStartResult,
  type VoiceIceServer,
} from '@canopy/protocol/remote-control';
import {
  VoiceLocalRequestSchema,
  type VoiceLocalStartResult,
} from '@canopy/desktop-shared/voice-call/local-call';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import type { CallOwner, VoiceCall } from './call';
import type { VoiceLanguageModel } from './conversation';
import type { VoiceMediaWindow } from './media-window';
import {
  stunServers,
  voiceCallUnavailableReason,
  type VoiceCallConfig,
} from './config';
import { turnServersFor } from './turn-credentials';

/** The model a call's replies come from, as the phone is told about it. */
export interface ReplyModel {
  /** `local`: replies stay on this computer. `cloud`: only text leaves it. */
  readonly placement: 'local' | 'cloud';
  readonly label: string;
  readonly languageModel: VoiceLanguageModel;
}

export interface VoiceCallServiceDeps {
  /** Whether calls are switched on (cheap; the hello asks it). */
  enabled(): boolean;
  readConfig(): Promise<VoiceCallConfig>;
  /**
   * The configured reply model, or null when it cannot answer now: the
   * small tasks model for a phone call, voice mode's voice agent model for
   * `local`.
   */
  replyModel(mode: 'phone' | 'local'): Promise<ReplyModel | null>;
  /**
   * A call for a config whose speech models are present: a phone call, or
   * with `local` desktop voice mode, which sends its handoffs itself.
   */
  createCall(
    callId: string,
    owner: CallOwner,
    config: VoiceCallConfig,
    replyModel: ReplyModel,
    mode: 'phone' | 'local',
    /** Voice mode's chat; null on Home until one opens. */
    target?: VoiceChatTarget | null,
  ): VoiceCall;
  /**
   * Desktop voice mode: whether this computer may use its microphone
   * (asking the person once when it has not decided).
   */
  microphoneAllowed(): Promise<boolean>;
  newId(): string;
  now(): number;
}

/** Refusals the phone reads (`Error.message`). */
export const VOICE_CALL_ERRORS = {
  invalid: 'voice_call_invalid_request',
  unavailable: 'voice_call_unavailable',
  busy: 'voice_call_busy',
  notFound: 'voice_call_not_found',
  microphoneDenied: 'voice_call_microphone_denied',
} as const;

/**
 * Serves `voice-call:signal` for paired phones. One call at a time on this
 * computer, owned by the phone session that started it: every later
 * operation must come from that same session, and the call ends when that
 * session ends or loses its pairing. A second start from the same session
 * replaces its call; another session is told the computer is busy.
 */
export class VoiceCallService {
  private call: VoiceCall | null = null;

  constructor(private readonly deps: VoiceCallServiceDeps) {}

  /** Whether this computer announces calls to phones now. */
  serves(): boolean {
    return this.deps.enabled();
  }

  async handle(owner: CallOwner, raw: unknown): Promise<unknown> {
    const parsed = VoiceCallSignalRequestSchema.safeParse(raw);
    if (!parsed.success) throw new Error(VOICE_CALL_ERRORS.invalid);
    const request = parsed.data;
    switch (request.op) {
      case 'capabilities':
        return this.capabilities(owner);
      case 'start':
        return this.start(owner, request.callId, request.offer.sdp);
      case 'ice':
        this.owned(owner, request.callId).addRemoteCandidates(
          request.candidates,
        );
        return { ok: true };
      case 'control':
        this.owned(owner, request.callId).control(request.action);
        return { ok: true };
      case 'handoff':
        this.owned(owner, request.callId).handoff(
          request.handoffId,
          request.action,
          {
            ...(request.worktreeId ? { worktreeId: request.worktreeId } : {}),
            ...(request.chatId ? { chatId: request.chatId } : {}),
          },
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
   * conversation as a phone call but this computer's microphone and
   * speakers, and the voice agent in core. It shares the one-call limit with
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
          {},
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
        ? await this.deps.replyModel('local')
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
    const call = this.deps.createCall(
      callId,
      owner,
      config,
      model,
      'local',
      target,
    );
    this.call = call;
    call.onEnded(() => {
      if (this.call === call) this.call = null;
    });
    await call.startLocal(endpoint());
    return { callId };
  }

  /** Ends the call, if any (shutdown, or calls turned off). */
  endAll(): void {
    this.call?.end('session_closed');
  }

  private async capabilities(
    owner: CallOwner,
    mode: 'phone' | 'local' = 'phone',
  ): Promise<VoiceCallCapabilities> {
    const config = await this.deps.readConfig();
    const configReason = voiceCallUnavailableReason(config, mode);
    const withIce = mode === 'phone';
    const model =
      configReason === null ? await this.deps.replyModel(mode) : null;
    const reason =
      configReason ??
      (model === null ? 'language_model_unavailable' : null) ??
      (this.call && !sameOwner(this.call.owner, owner) ? 'busy' : null);
    return {
      version: VOICE_CALL_PROTOCOL_VERSION,
      available: reason === null,
      ...(reason === null ? {} : { reason }),
      ...(model
        ? {
            languageModel: { placement: model.placement, label: model.label },
          }
        : {}),
      iceServers: reason === null && withIce ? this.iceServers(config) : [],
      relayOnly: config.relayOnly,
    };
  }

  private iceServers(config: VoiceCallConfig): VoiceIceServer[] {
    return [
      ...stunServers(config),
      ...turnServersFor(config.turn, this.deps.newId(), this.deps.now()),
    ];
  }

  private async start(
    owner: CallOwner,
    callId: string,
    offerSdp: string,
  ): Promise<VoiceCallStartResult> {
    const config = await this.deps.readConfig();
    const model =
      voiceCallUnavailableReason(config) === null
        ? await this.deps.replyModel('phone')
        : null;
    if (model === null) throw new Error(VOICE_CALL_ERRORS.unavailable);
    const current = this.call;
    if (current) {
      if (!sameOwner(current.owner, owner))
        throw new Error(VOICE_CALL_ERRORS.busy);
      current.end('replaced');
    }
    const call = this.deps.createCall(callId, owner, config, model, 'phone');
    this.call = call;
    call.onEnded(() => {
      if (this.call === call) this.call = null;
    });
    const sdp = await call.answer(
      offerSdp,
      this.iceServers(config),
      config.relayOnly,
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

function sameOwner(a: CallOwner, b: CallOwner): boolean {
  return (
    a.bridgeId === b.bridgeId && a.controllerDeviceId === b.controllerDeviceId
  );
}
