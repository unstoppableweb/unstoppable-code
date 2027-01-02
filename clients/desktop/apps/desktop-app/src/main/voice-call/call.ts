import {
  VOICE_CALL_LIMITS,
  type VoiceCallEndReason,
  type VoiceCallEvent,
  type VoiceHandoffStatus,
  type VoiceIceCandidate,
  type VoiceIceServer,
} from '@canopy/protocol/remote-control';
import type { VoiceMediaEvent } from '@canopy/desktop-shared/voice-call/media-channels';
import {
  VOICE_MODE_HOME_HANDOVER_MS,
  type VoiceHomeSendOutcome,
} from '@canopy/desktop-shared/voice-call/local-call';
import type {
  VoiceChatTarget,
  VoiceDeliveryCue,
  VoiceSpeechSurface,
} from '@canopy/protocol/canopy-core';
import { speakable } from '@canopy/core-runtime/voice';
import type { CloudSpeechFallbackReason } from './cloud-speech-client';
import type { AsrModelFiles, CloudTtsConfig, TtsModelFiles } from './config';
import type { SpeechWorkerCommand } from './speech-protocol';
import {
  GREETING_CUE,
  VoiceConversation,
  type ConversationEvent,
  type VoiceAgentTurn,
} from './conversation';
import type { VoiceMediaWindow } from './media-window';
import type { SpeechEngines } from './speech-host';

export interface CallOwner {
  readonly controllerDeviceId: string;
  readonly bridgeId: number;
  push(event: VoiceCallEvent): void;
  isAuthorized(): boolean;
  onGone(listener: () => void): () => void;
  readonly greets: boolean;
}

export interface VoiceModeAgent {
  reply(
    target: VoiceChatTarget,
    sessionId: string,
    utteranceId: string,
    text: string,
  ): Promise<VoiceAgentTurn>;
  answer(
    target: VoiceChatTarget,
    sessionId: string,
    handoffId: string,
    send: boolean,
    spoken?: { readonly utteranceId: string; readonly text: string },
  ): Promise<VoiceAgentTurn>;
  follow(
    target: VoiceChatTarget,
    sessionId: string,
    text: string,
    sentAfter: number,
  ): Promise<{
    readonly handoffId: string;
    readonly title: string;
    readonly status: VoiceHandoffStatus;
  } | null>;
  report(
    target: VoiceChatTarget,
    sessionId: string,
    handoffId: string,
  ): Promise<{
    readonly status: VoiceHandoffStatus;
    readonly say: string | null;
  } | null>;
}

export interface VoiceCallTimers {
  setTimeout(callback: () => void, ms: number): NodeJS.Timeout;
  clearTimeout(handle: NodeJS.Timeout): void;
  setInterval(callback: () => void, ms: number): NodeJS.Timeout;
  clearInterval(handle: NodeJS.Timeout): void;
  now(): number;
}

export interface CallCloudSpeech {
  synthesize(event: {
    id: string;
    epoch: number;
    text: string;
    cue?: VoiceDeliveryCue;
  }): void;
  warm(): void;
  cancel(): void;
  close(): void;
}

export interface VoiceCallDeps {
  readonly models: { asr: AsrModelFiles; tts: TtsModelFiles };
  readonly agent: VoiceModeAgent;
  readonly target: VoiceChatTarget | null;
  openMedia(): Promise<VoiceMediaWindow>;
  startSpeech(models: {
    asr: AsrModelFiles;
    tts: TtsModelFiles;
  }): Promise<SpeechEngines>;
  onChatTurnEnded?(target: VoiceChatTarget, listener: () => void): () => void;
  cloudSpeech?(options: {
    readonly config: CloudTtsConfig;
    readonly surface: () => VoiceSpeechSurface;
    readonly sessionId: string;
    readonly chat: () => VoiceChatTarget | null;
    readonly reply: (command: SpeechWorkerCommand) => void;
    readonly onFallback: (reason: CloudSpeechFallbackReason) => void;
  }): CallCloudSpeech;
  newId(): string;
  timers: VoiceCallTimers;
  log(
    message: string,
    fields?: Record<string, string | number | boolean>,
  ): void;
}

interface TurnTiming {
  readonly heardAt: number;
  readonly endpointMs: number | null;
  replyMs?: number;
  handoff?: string;
  phraseId?: string;
}

interface HeldGreeting {
  readonly id: string;
  readonly text: string;
  readonly startedAt: number;
  heldAt: number | null;
  connectedAt: number | null;
  readyAt: number | null;
  begun: boolean;
}

interface ResultTiming {
  readonly sentAt: number;
  readonly reportedAt: number;
  readonly polls: number;
  readonly status: string;
  readonly text: string;
  phraseId?: string;
}

const ANSWER_TIMEOUT_MS = 15_000;
const DISCONNECT_GRACE_MS = 15_000;
const AUTHORIZATION_CHECK_MS = 5_000;
const PENDING_SPEECH_MS = 1_000;
const HANDOFF_POLL_MS = 3_000;
const GREETING = "Hi, I'm listening.";
const GREETING_HOLD_TIMEOUT_MS = 20_000;
const BEGIN_TIMEOUT_MS = 15_000;
const HANDOFF_REPORT_FAILURES = 10;
const HOME_FOLLOW_DEADLINE_MS = 60_000;
const HOME_SEND_REPORT_MS = 5_000;
const HOME_SEND_STARTED_LINE = 'On it.';
const CLOUD_FALLBACK_LINES: Readonly<
  Record<CloudSpeechFallbackReason, string>
> = {
  unfunded: "I'm out of credits, so I'm using the standard voice.",
  policy_blocked:
    "Your organization doesn't allow this voice, so I'm using the standard one.",
  payer_unknown:
    "I couldn't check who pays for this chat, so I'm using the standard voice.",
  unavailable:
    "I couldn't reach the voice service, so I'm using the standard voice.",
};
const HOME_SEND_BLOCKED_LINE =
  "I couldn't start a chat for that. Check Home, then say it again.";

export class VoiceCall {
  readonly expiresAt: number;
  private readonly sessionId: string;
  private conversation: VoiceConversation | null = null;
  private media: VoiceMediaWindow | null = null;
  private speech: SpeechEngines | null = null;
  private epoch = 0;
  private sentCandidates = 0;
  private receivedCandidates = 0;
  private connected = false;
  private ended = false;
  private readonly timeouts: NodeJS.Timeout[] = [];
  private readonly intervals: NodeJS.Timeout[] = [];
  private disconnectTimer: NodeJS.Timeout | null = null;
  private offOwnerGone: (() => void) | null = null;
  private target: VoiceChatTarget | null;
  private homeTurnAt: number | null = null;
  private homeTurnText: string | null = null;
  private homeFollow: NodeJS.Timeout | null = null;
  private homeSendWaiter: ((outcome: VoiceHomeSendOutcome) => void) | null =
    null;
  private readonly following = new Map<
    string,
    { readonly timer: NodeJS.Timeout; readonly offTurnEnded: () => void }
  >();
  private surface: VoiceSpeechSurface = 'call';
  private cloud: CallCloudSpeech | null = null;
  private fallbackLine: string | null = null;
  private fallbackUtterance: string | null = null;
  private fallbackHeard = false;
  private fallbackOwed = false;
  private lastPartialAt: number | null = null;
  private turnTiming: TurnTiming | null = null;
  private readonly resultTimings = new Map<string, ResultTiming>();
  private greeting: HeldGreeting | null = null;
  private readonly endListeners = new Set<
    (reason: VoiceCallEndReason) => void
  >();

  constructor(
    readonly callId: string,
    readonly owner: CallOwner,
    private readonly deps: VoiceCallDeps,
  ) {
    this.expiresAt = deps.timers.now() + VOICE_CALL_LIMITS.maxCallMs;
    this.sessionId = deps.newId();
    this.target = deps.target;
  }

  retarget(target: VoiceChatTarget): void {
    if (this.ended) return;
    const fromHome = this.target === null;
    this.target = target;
    const text = this.homeTurnText;
    const heardAt = this.homeTurnAt;
    this.homeTurnText = null;
    if (
      fromHome &&
      text !== null &&
      heardAt !== null &&
      this.deps.timers.now() - heardAt <= VOICE_MODE_HOME_HANDOVER_MS
    )
      this.followHomeTurn(target, text, heardAt);
  }

  private checkHomeHandover(): void {
    if (
      this.target !== null ||
      this.homeTurnText === null ||
      this.homeTurnAt === null ||
      this.deps.timers.now() - this.homeTurnAt <= VOICE_MODE_HOME_HANDOVER_MS
    )
      return;
    this.homeTurnText = null;
    this.conversation?.announce(
      "I couldn't open a chat for that. Try saying it again.",
    );
  }

  homeSend(outcome: VoiceHomeSendOutcome): void {
    if (this.ended || this.target !== null) return;
    const waiter = this.homeSendWaiter;
    if (waiter !== null) {
      waiter(outcome);
      return;
    }
    if (outcome === 'blocked' && this.homeTurnText !== null) {
      this.clearHomeTurn();
      this.conversation?.announce(HOME_SEND_BLOCKED_LINE);
    }
  }

  private clearHomeTurn(): void {
    this.homeTurnAt = null;
    this.homeTurnText = null;
  }

  private awaitHomeSend(): Promise<VoiceAgentTurn> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const settle = (outcome: VoiceHomeSendOutcome): void => {
        if (this.homeSendWaiter !== settle) return;
        this.homeSendWaiter = null;
        if (timer !== null) this.deps.timers.clearTimeout(timer);
        if (outcome === 'blocked') this.clearHomeTurn();
        resolve({
          say:
            outcome === 'started'
              ? HOME_SEND_STARTED_LINE
              : HOME_SEND_BLOCKED_LINE,
          handoff: null,
        });
      };
      this.homeSendWaiter = settle;
      timer = this.deps.timers.setTimeout(
        () => settle('blocked'),
        HOME_SEND_REPORT_MS,
      );
    });
  }

  onEnded(listener: (reason: VoiceCallEndReason) => void): void {
    this.endListeners.add(listener);
  }

  async answer(
    offerSdp: string,
    iceServers: VoiceIceServer[],
    relayOnly: boolean,
    greeting?: string,
  ): Promise<string> {
    const { deps } = this;
    const media = await this.prepare(() => deps.openMedia());
    if (greeting !== undefined) this.holdGreeting(media, greeting);
    const answer = new Promise<string>((resolve, reject) => {
      const timer = deps.timers.setTimeout(
        () => reject(new Error('voice_call_answer_timeout')),
        ANSWER_TIMEOUT_MS,
      );
      this.onEnded(() => {
        deps.timers.clearTimeout(timer);
        reject(new Error('voice_call_media_failed'));
      });
      media.onEvent((event) => {
        if (event.type === 'answer') {
          deps.timers.clearTimeout(timer);
          resolve(event.sdp);
        } else if (event.type === 'failed' && event.stage === 'negotiation') {
          deps.timers.clearTimeout(timer);
          reject(new Error('voice_call_negotiation_failed'));
        }
      });
    });
    media.send({ type: 'answer', offerSdp, iceServers, relayOnly });
    try {
      return await answer;
    } catch (error) {
      this.end('media_failed');
      throw error;
    }
  }

  async startLocal(endpoint: VoiceMediaWindow): Promise<void> {
    const { deps } = this;
    this.surface = 'voice_mode';
    const media = await this.prepare(() => Promise.resolve(endpoint));
    const started = new Promise<void>((resolve, reject) => {
      const timer = deps.timers.setTimeout(
        () => reject(new Error('voice_call_media_timeout')),
        ANSWER_TIMEOUT_MS,
      );
      this.onEnded((reason) => {
        deps.timers.clearTimeout(timer);
        reject(
          new Error(
            reason === 'microphone_denied'
              ? 'voice_call_microphone_denied'
              : 'voice_call_media_failed',
          ),
        );
      });
      media.onEvent((event) => {
        if (event.type === 'local-started') {
          deps.timers.clearTimeout(timer);
          resolve();
        } else if (event.type === 'failed') {
          deps.timers.clearTimeout(timer);
          reject(
            new Error(
              event.stage === 'microphone'
                ? 'voice_call_microphone_denied'
                : 'voice_call_media_failed',
            ),
          );
        }
      });
    });
    media.send({ type: 'local-start' });
    try {
      await started;
    } catch (error) {
      this.end(
        error instanceof Error &&
          error.message === 'voice_call_microphone_denied'
          ? 'microphone_denied'
          : 'media_failed',
      );
      throw error;
    }
  }

  private holdGreeting(media: VoiceMediaWindow, text: string): void {
    const { deps } = this;
    const id = deps.newId();
    this.greeting = {
      id,
      text,
      startedAt: deps.timers.now(),
      heldAt: null,
      connectedAt: null,
      readyAt: null,
      begun: false,
    };
    media.send({ type: 'hold' });
    this.listen(false);
    this.postSpeech(id, text, GREETING_CUE);
    this.schedule(() => {
      if (this.greeting?.heldAt === null) this.end('speech_failed');
    }, GREETING_HOLD_TIMEOUT_MS);
  }

  private listen(on: boolean): void {
    this.speech?.asr.post({ type: 'listen', on });
    this.media?.send({ type: 'listen', on });
  }

  private postSpeech(id: string, text: string, cue?: VoiceDeliveryCue): void {
    this.speech?.tts.post({
      type: 'speak',
      id,
      text,
      epoch: this.epoch,
      kokoroReadings: true,
      ...(cue === undefined ? {} : { cue }),
    });
  }

  private get ringing(): boolean {
    return this.greeting !== null && !this.greeting.begun;
  }

  private greetingReady(): void {
    const greeting = this.greeting;
    if (
      greeting === null ||
      greeting.readyAt !== null ||
      greeting.heldAt === null ||
      !this.connected
    )
      return;
    greeting.readyAt = this.deps.timers.now();
    this.push({ kind: 'greeting-ready', callId: this.callId });
    this.schedule(() => {
      if (!greeting.begun) this.end('connect_timeout');
    }, BEGIN_TIMEOUT_MS);
  }

  begin(): void {
    const greeting = this.greeting;
    const media = this.media;
    const conversation = this.conversation;
    if (
      this.ended ||
      greeting === null ||
      greeting.readyAt === null ||
      greeting.begun ||
      media === null ||
      conversation === null
    )
      return;
    greeting.begun = true;
    media.send({ type: 'release' });
    this.listen(true);
    conversation.greetPrepared(greeting.id, greeting.text);
    const now = this.deps.timers.now();
    this.deps.log('Voice call answer timing', {
      greetingHeldMs: (greeting.heldAt ?? now) - greeting.startedAt,
      connectedMs: (greeting.connectedAt ?? now) - greeting.startedAt,
      readyMs: greeting.readyAt - greeting.startedAt,
      beginMs: now - greeting.readyAt,
    });
    if (this.fallbackLine !== null) conversation.announce(this.fallbackLine);
  }

  private async prepare(
    open: () => Promise<VoiceMediaWindow>,
  ): Promise<VoiceMediaWindow> {
    const { deps } = this;
    let media: VoiceMediaWindow;
    let speech: SpeechEngines;
    try {
      media = await open();
      if (this.ended) {
        media.close();
        throw new Error('voice_call_ended');
      }
      this.media = media;
      speech = await deps.startSpeech(deps.models);
      if (this.ended) {
        speech.close();
        throw new Error('voice_call_ended');
      }
      this.speech = speech;
    } catch (error) {
      this.end('speech_failed');
      throw error;
    }
    const tts = deps.models.tts;
    if (tts.kind === 'cloud' && deps.cloudSpeech) {
      this.cloud = deps.cloudSpeech({
        config: tts,
        surface: () => this.surface,
        sessionId: this.sessionId,
        chat: () => this.target,
        reply: (command) => speech.tts.post(command),
        onFallback: (reason) => this.cloudFellBack(reason),
      });
      this.cloud.warm();
    }
    media.attachPorts(speech.mediaPorts.asr, speech.mediaPorts.tts);
    media.onGone(() => this.end('media_failed'));
    speech.asr.onExit(() => this.end('speech_failed'));
    speech.tts.onExit(() => this.end('speech_failed'));

    const agent = deps.agent;
    const conversation = new VoiceConversation({
      agent: {
        reply: (text): Promise<VoiceAgentTurn> => {
          const target = this.target;
          if (target === null) {
            const now = deps.timers.now();
            const waiting =
              this.homeTurnAt !== null &&
              now - this.homeTurnAt < VOICE_MODE_HOME_HANDOVER_MS;
            if (waiting)
              return Promise.resolve({
                say: "One moment, the chat's still opening. Say that again once it's open.",
                handoff: null,
              });
            this.homeTurnAt = now;
            this.homeTurnText = text;
            return this.timeReply(() => this.awaitHomeSend());
          }
          return this.timeReply(() =>
            agent.reply(target, this.sessionId, deps.newId(), text),
          );
        },
        answer: (handoffId, send, _signal, spoken): Promise<VoiceAgentTurn> => {
          const target = this.target;
          if (target === null)
            return Promise.reject(new Error('voice_mode_no_chat'));
          return this.timeReply(() =>
            agent.answer(
              target,
              this.sessionId,
              handoffId,
              send,
              spoken === undefined
                ? undefined
                : { utteranceId: deps.newId(), text: spoken },
            ),
          );
        },
      },
      speak: (id, text, cue): void => {
        this.postSpeech(id, text, cue);
        this.spokeLine(id, text);
        this.timePhrase(id, text);
      },
      performsCues: (): boolean =>
        this.cloud !== null && this.fallbackLine === null,
      stopSpeaking: (): void => {
        this.epoch += 1;
        speech.tts.post({ type: 'cancel', epoch: this.epoch });
        this.cloud?.cancel();
        media.send({ type: 'flush', epoch: this.epoch });
        if (this.fallbackUtterance !== null) {
          this.fallbackUtterance = null;
          this.fallbackOwed = true;
        }
      },
      emit: (event): void => this.emit(event),
      newId: (): string => deps.newId(),
      now: (): number => deps.timers.now(),
    });
    this.conversation = conversation;

    speech.asr.onEvent((event) => {
      if (event.type === 'partial') {
        this.lastPartialAt = deps.timers.now();
        conversation.partial(event.text);
      } else if (event.type === 'final') {
        const heardAt = deps.timers.now();
        this.turnTiming = {
          heardAt,
          endpointMs:
            this.lastPartialAt === null ? null : heardAt - this.lastPartialAt,
        };
        this.lastPartialAt = null;
        conversation.final(event.text).catch((error: unknown) => {
          this.deps.log('Voice call reply failed', {
            error: error instanceof Error ? error.name : 'unknown',
          });
        });
      } else if (event.type === 'error') this.end('speech_failed');
    });
    speech.tts.onEvent((event) => {
      if (event.type === 'synthesize') {
        this.cloud?.synthesize(event);
        return;
      }
      if (event.type === 'phrase-audio') {
        this.phraseAudio(event.id, event.waitMs);
        return;
      }
      if (event.type !== 'error') return;
      this.deps.log('Voice call synthesis failed', { code: event.code });
      if (this.greeting?.heldAt === null) {
        this.end('speech_failed');
        return;
      }
      if (event.code === 'model_load_failed') this.end('speech_failed');
    });

    media.onEvent((event) => this.onMedia(event));
    this.schedule(() => {
      if (!this.connected) this.end('connect_timeout');
    }, VOICE_CALL_LIMITS.connectTimeoutMs);
    this.schedule(() => this.end('expired'), VOICE_CALL_LIMITS.maxCallMs);
    this.intervals.push(
      deps.timers.setInterval(() => {
        if (!this.owner.isAuthorized()) this.end('session_closed');
      }, AUTHORIZATION_CHECK_MS),
    );
    this.intervals.push(
      deps.timers.setInterval(() => {
        this.checkHomeHandover();
        conversation.speakPending();
      }, PENDING_SPEECH_MS),
    );
    this.offOwnerGone = this.owner.onGone(() => this.end('session_closed'));
    return media;
  }

  addRemoteCandidates(candidates: VoiceIceCandidate[]): void {
    if (this.ended || !this.media) return;
    const room = VOICE_CALL_LIMITS.candidatesPerCall - this.receivedCandidates;
    if (room <= 0) return;
    const accepted = candidates.slice(0, room);
    this.receivedCandidates += accepted.length;
    this.media.send({ type: 'remote-ice', candidates: accepted });
  }

  control(action: 'mute' | 'unmute' | 'stop-speaking'): void {
    const conversation = this.conversation;
    if (this.ended || !conversation || this.ringing) return;
    if (action === 'stop-speaking') {
      conversation.stopSpeaking();
      return;
    }
    const on = action === 'unmute';
    this.speech?.asr.post({ type: 'listen', on });
    this.media?.send({ type: 'listen', on });
    conversation.setMuted(!on);
  }

  handoff(handoffId: string, action: 'confirm' | 'decline'): void {
    const conversation = this.conversation;
    if (this.ended || !conversation) return;
    if (action === 'confirm') conversation.confirmHandoff(handoffId);
    else conversation.declineHandoff(handoffId);
  }

  end(reason: VoiceCallEndReason): void {
    if (this.ended) return;
    this.ended = true;
    for (const timer of this.timeouts) this.deps.timers.clearTimeout(timer);
    for (const timer of this.intervals) this.deps.timers.clearInterval(timer);
    if (this.disconnectTimer !== null)
      this.deps.timers.clearTimeout(this.disconnectTimer);
    this.offOwnerGone?.();
    this.offOwnerGone = null;
    if (this.homeFollow !== null)
      this.deps.timers.clearInterval(this.homeFollow);
    this.homeFollow = null;
    this.homeSendWaiter?.('blocked');
    for (const followed of this.following.values()) {
      this.deps.timers.clearInterval(followed.timer);
      followed.offTurnEnded();
    }
    this.following.clear();
    this.conversation?.end();
    this.push({ kind: 'state', callId: this.callId, state: 'ended', reason });
    this.cloud?.close();
    this.cloud = null;
    this.media?.close();
    this.speech?.close();
    this.deps.log('Voice call ended', {
      reason,
      connected: this.connected,
      sentCandidates: this.sentCandidates,
      receivedCandidates: this.receivedCandidates,
    });
    for (const listener of this.endListeners) listener(reason);
    this.endListeners.clear();
  }

  private onMedia(event: VoiceMediaEvent): void {
    if (this.ended) return;
    switch (event.type) {
      case 'local-ice':
        if (this.sentCandidates >= VOICE_CALL_LIMITS.candidatesPerCall) return;
        this.sentCandidates += 1;
        this.push({
          kind: 'ice',
          callId: this.callId,
          candidates: [event.candidate],
        });
        return;
      case 'connection':
        if (event.state === 'connected') {
          if (this.disconnectTimer !== null) {
            this.deps.timers.clearTimeout(this.disconnectTimer);
            this.disconnectTimer = null;
          }
          if (!this.connected) {
            this.connected = true;
            this.deps.log('Voice call connected');
            const greeting = this.greeting;
            if (greeting !== null) {
              greeting.connectedAt = this.deps.timers.now();
              this.greetingReady();
            } else if (this.owner.greets) this.conversation?.greet(GREETING);
            else this.conversation?.begin();
          }
        } else if (event.state === 'disconnected') {
          this.disconnectTimer ??= this.deps.timers.setTimeout(
            () => this.end('media_failed'),
            DISCONNECT_GRACE_MS,
          );
        } else {
          this.end('media_failed');
        }
        return;
      case 'held': {
        const greeting = this.greeting;
        if (greeting?.id !== event.id || greeting.heldAt !== null) return;
        greeting.heldAt = this.deps.timers.now();
        this.greetingReady();
        return;
      }
      case 'utterance-done':
        if (event.id === this.fallbackUtterance) {
          this.fallbackUtterance = null;
          this.fallbackHeard = true;
        }
        this.conversation?.utteranceDone(event.id);
        return;
      case 'local-started':
        if (!this.connected) {
          this.connected = true;
          this.deps.log('Voice call started on this computer');
          this.conversation?.begin();
        }
        return;
      case 'failed':
        if (event.stage === 'media') this.end('media_failed');
        else if (event.stage === 'microphone') this.end('microphone_denied');
        return;
      case 'answer':
        return;
    }
  }

  private cloudFellBack(reason: CloudSpeechFallbackReason): void {
    if (this.ended || this.fallbackLine !== null) return;
    this.fallbackLine = CLOUD_FALLBACK_LINES[reason];
    this.deps.log('Voice call switched to the standard voice', { reason });
    if (this.ringing) return;
    this.conversation?.announce(this.fallbackLine);
  }

  private spokeLine(id: string, text: string): void {
    const line = this.fallbackLine;
    if (line === null || this.fallbackHeard) return;
    if (text === speakable(line)) {
      this.fallbackUtterance = id;
      this.fallbackOwed = false;
      return;
    }
    if (!this.fallbackOwed) return;
    this.fallbackOwed = false;
    queueMicrotask(() => {
      if (!this.ended && !this.fallbackHeard) this.conversation?.announce(line);
    });
  }

  private emit(event: ConversationEvent): void {
    if (event.kind === 'handoff' && event.status === 'sent')
      this.follow(event.handoffId, event.title);
    this.push({ ...event, callId: this.callId });
  }

  private followHomeTurn(
    target: VoiceChatTarget,
    text: string,
    heardAt: number,
  ): void {
    const agent = this.deps.agent;
    if (this.homeFollow !== null)
      this.deps.timers.clearInterval(this.homeFollow);
    let attempts = 0;
    let busy = false;
    const stop = (): void => {
      if (this.homeFollow !== null)
        this.deps.timers.clearInterval(this.homeFollow);
      this.homeFollow = null;
    };
    const attempt = async (): Promise<void> => {
      if (this.ended) return;
      if (this.deps.timers.now() - heardAt > HOME_FOLLOW_DEADLINE_MS) {
        stop();
        this.deps.log('Voice mode could not find Home’s turn in its chat', {
          attempts,
        });
        this.conversation?.announce(
          "I can't check on that from here. The answer will be in the chat.",
        );
        return;
      }
      if (busy) return;
      busy = true;
      attempts += 1;
      try {
        const handoff = await agent.follow(
          target,
          this.sessionId,
          text,
          heardAt,
        );
        if (this.ended || this.homeFollow === null) return;
        if (handoff !== null) {
          stop();
          if (handoff.status !== 'done' && handoff.status !== 'failed')
            this.follow(handoff.handoffId, handoff.title);
        }
      } catch (error) {
        this.deps.log('Voice mode Home follow failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      } finally {
        busy = false;
      }
    };
    this.homeFollow = this.deps.timers.setInterval(
      () => void attempt(),
      HANDOFF_POLL_MS,
    );
  }

  private follow(handoffId: string, title: string): void {
    const agent = this.deps.agent;
    const target = this.target;
    if (target === null || this.following.has(handoffId)) return;
    let busy = false;
    let again = false;
    let failures = 0;
    let polls = 0;
    const sentAt = this.deps.timers.now();
    const stop = (): void => {
      const followed = this.following.get(handoffId);
      if (followed !== undefined) {
        this.deps.timers.clearInterval(followed.timer);
        followed.offTurnEnded();
      }
      this.following.delete(handoffId);
    };
    const poll = async (): Promise<void> => {
      if (this.ended) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      again = false;
      try {
        polls += 1;
        const report = await agent.report(target, this.sessionId, handoffId);
        failures = 0;
        if (this.ended) return;
        if (report === null) {
          stop();
          return;
        }
        if (
          report.say &&
          (report.status === 'done' || report.status === 'failed')
        )
          this.resultTimings.set(handoffId, {
            sentAt,
            reportedAt: this.deps.timers.now(),
            polls,
            status: report.status,
            text: speakable(report.say),
          });
        if (report.say) this.conversation?.announce(report.say);
        this.push({
          kind: 'handoff',
          callId: this.callId,
          handoffId,
          status: report.status,
          title,
        });
        if (report.status === 'done' || report.status === 'failed') stop();
      } catch {
        failures += 1;
        if (failures >= HANDOFF_REPORT_FAILURES) {
          stop();
          if (!this.ended)
            this.conversation?.announce(
              "I can't check on that right now. It'll be in the chat.",
            );
        }
      } finally {
        busy = false;
      }
      if (again && this.following.has(handoffId)) void poll();
    };
    const timer = this.deps.timers.setInterval(
      () => void poll(),
      HANDOFF_POLL_MS,
    );
    const offTurnEnded =
      this.deps.onChatTurnEnded?.(target, () => void poll()) ??
      ((): void => undefined);
    this.following.set(handoffId, { timer, offTurnEnded });
  }

  private async timeReply(
    reply: () => Promise<VoiceAgentTurn>,
  ): Promise<VoiceAgentTurn> {
    const timing = this.turnTiming;
    const startedAt = this.deps.timers.now();
    const turn = await reply();
    if (timing !== null && this.turnTiming === timing) {
      timing.replyMs = this.deps.timers.now() - startedAt;
      timing.handoff = turn.handoff?.status ?? 'none';
    }
    return turn;
  }

  private timePhrase(id: string, text: string): void {
    const turn = this.turnTiming;
    if (turn?.replyMs !== undefined && turn.phraseId === undefined)
      turn.phraseId = id;
    for (const result of this.resultTimings.values())
      if (result.phraseId === undefined && text === result.text) {
        result.phraseId = id;
        return;
      }
  }

  private phraseAudio(id: string, waitMs: number): void {
    const now = this.deps.timers.now();
    const turn = this.turnTiming;
    if (turn !== null && turn.phraseId === id) {
      this.turnTiming = null;
      this.deps.log('Voice turn timing', {
        surface: this.surface,
        ...(turn.endpointMs === null ? {} : { endpointMs: turn.endpointMs }),
        replyMs: turn.replyMs ?? -1,
        speechMs: waitMs,
        firstAudioMs: now - turn.heardAt,
        handoff: turn.handoff ?? 'none',
      });
    }
    for (const [handoffId, result] of this.resultTimings) {
      if (result.phraseId !== id) continue;
      this.resultTimings.delete(handoffId);
      this.deps.log('Voice handoff result timing', {
        surface: this.surface,
        status: result.status,
        polls: result.polls,
        reportedMs: result.reportedAt - result.sentAt,
        speechMs: waitMs,
        resultAudioMs: now - result.sentAt,
      });
      return;
    }
  }

  private push(event: VoiceCallEvent): void {
    this.owner.push(event);
  }

  private schedule(callback: () => void, ms: number): void {
    this.timeouts.push(this.deps.timers.setTimeout(callback, ms));
  }
}
