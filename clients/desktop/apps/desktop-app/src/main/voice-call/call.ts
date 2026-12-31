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

/** The phone that owns a call: its Remote Control session's bridge. */
export interface CallOwner {
  readonly controllerDeviceId: string;
  readonly bridgeId: number;
  /** Sends to that phone's session only. */
  push(event: VoiceCallEvent): void;
  /** False once the session is gone or lost its pairing. */
  isAuthorized(): boolean;
  /** Calls `listener` once the owner is gone; returns its removal. */
  onGone(listener: () => void): () => void;
  /**
   * Whether the call opens with a spoken greeting: a phone's does. Web
   * Remote Control's voice mode opens quietly, as this computer's does: its
   * composer already says Listening… and plays the connected sound.
   */
  readonly greets: boolean;
}

/**
 * The voice agent and its handoffs, in core (CAN-8468): the
 * `core.voice.agent.reply`, `core.voice.handoff.answer` and
 * `core.voice.handoff.report` operations for the call's chat, run as the
 * call's own caller: this computer's person for voice mode, the paired
 * phone for a phone call (CAN-8781). The call mints the voice session's ID.
 */
export interface VoiceModeAgent {
  reply(
    target: VoiceChatTarget,
    sessionId: string,
    utteranceId: string,
    text: string,
  ): Promise<VoiceAgentTurn>;
  /** `spoken`: the person's answer aloud, saved as their voice turn. */
  answer(
    target: VoiceChatTarget,
    sessionId: string,
    handoffId: string,
    send: boolean,
    spoken?: { readonly utteranceId: string; readonly text: string },
  ): Promise<VoiceAgentTurn>;
  /**
   * Follows the message Home sent with the person's first turn in the chat
   * it opened, sent at or after `sentAfter`; null while the chat doesn't
   * show it yet.
   */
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
  /** Null once core no longer follows the handoff (it said why already). */
  report(
    target: VoiceChatTarget,
    sessionId: string,
    handoffId: string,
  ): Promise<{
    readonly status: VoiceHandoffStatus;
    readonly say: string | null;
  } | null>;
}

/** Timers the call's handoff following uses. */
export interface VoiceCallTimers {
  setTimeout(callback: () => void, ms: number): NodeJS.Timeout;
  clearTimeout(handle: NodeJS.Timeout): void;
  setInterval(callback: () => void, ms: number): NodeJS.Timeout;
  clearInterval(handle: NodeJS.Timeout): void;
  now(): number;
}

/** A call's paid cloud voice (`cloud-speech-host.ts`). */
export interface CallCloudSpeech {
  /** One phrase; `cue` is rendered as the model's markup on its request. */
  synthesize(event: {
    id: string;
    epoch: number;
    text: string;
    cue?: VoiceDeliveryCue;
  }): void;
  /** Opens its connection ahead of the first phrase. */
  warm(): void;
  /** An interruption: drops the requests in flight. */
  cancel(): void;
  close(): void;
}

export interface VoiceCallDeps {
  readonly models: { asr: AsrModelFiles; tts: TtsModelFiles };
  /**
   * The voice agent in core, which replies, hands off to the call's chat
   * and reports progress.
   */
  readonly agent: VoiceModeAgent;
  /**
   * The chat the call talks to: the phone's chosen chat, or voice mode's
   * composer chat (null on Home until one opens).
   */
  readonly target: VoiceChatTarget | null;
  openMedia(): Promise<VoiceMediaWindow>;
  startSpeech(models: {
    asr: AsrModelFiles;
    tts: TtsModelFiles;
  }): Promise<SpeechEngines>;
  /**
   * Calls `listener` each time a turn in `target`'s chat ends, so a handoff
   * is reported as soon as its work finishes; returns its removal. Without
   * it, handoffs are found finished by their regular checks alone.
   */
  onChatTurnEnded?(target: VoiceChatTarget, listener: () => void): () => void;
  /** The paid cloud voice, when `models.tts` is the cloud config. */
  cloudSpeech?(options: {
    readonly config: CloudTtsConfig;
    readonly surface: () => VoiceSpeechSurface;
    /** The call's billing session id: its core voice session id. */
    readonly sessionId: string;
    /** The chat that pays for the next phrase, read per phrase. */
    readonly chat: () => VoiceChatTarget | null;
    readonly reply: (command: SpeechWorkerCommand) => void;
    readonly onFallback: (reason: CloudSpeechFallbackReason) => void;
  }): CallCloudSpeech;
  newId(): string;
  timers: VoiceCallTimers;
  /** Lifecycle only: reason codes and counts, never SDP, audio or text. */
  log(
    message: string,
    fields?: Record<string, string | number | boolean>,
  ): void;
}

/** A turn's timeline: from the person's final transcript to first audio. */
interface TurnTiming {
  readonly heardAt: number;
  /** From the last partial to the final transcript (endpointing). */
  readonly endpointMs: number | null;
  replyMs?: number;
  handoff?: string;
  /** The reply's first phrase, whose audio ends the timeline. */
  phraseId?: string;
}

/**
 * A phone's greeting, synthesized while the call rings and held in the media
 * window until the phone answers with `begin`; times are for the log.
 */
interface HeldGreeting {
  readonly id: string;
  readonly text: string;
  readonly startedAt: number;
  heldAt: number | null;
  connectedAt: number | null;
  readyAt: number | null;
  begun: boolean;
}

/** A handoff's result line: from the send to its audio. */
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
/** How often a progress line queued while the person talked is retried. */
const PENDING_SPEECH_MS = 1_000;
/** How often a sent handoff's progress is checked. */
const HANDOFF_POLL_MS = 3_000;
const GREETING = "Hi, I'm listening.";
/** A phone's greeting must be held, its audio whole, within this of start. */
const GREETING_HOLD_TIMEOUT_MS = 20_000;
/** After `greeting-ready`, how long the call waits for the phone's `begin`. */
const BEGIN_TIMEOUT_MS = 15_000;
/** Failed progress checks in a row before the call stops following. */
const HANDOFF_REPORT_FAILURES = 10;
/**
 * Voice mode: how long after Home's turn was heard the call keeps looking
 * for it in the chat it opened (a new worktree's chat can take a while).
 */
const HOME_FOLLOW_DEADLINE_MS = 60_000;
/**
 * Voice mode on Home: how long the call waits for the window to say whether
 * Home's send of the first turn started. Home decides at once; a window that
 * never says (it closed) counts as a blocked send.
 */
const HOME_SEND_REPORT_MS = 5_000;
const HOME_SEND_STARTED_LINE = 'On it.';
/**
 * What the call says, once, when it switches from the paid cloud voice to
 * the standard voice. Spoken in the standard voice and captioned.
 */
const CLOUD_FALLBACK_LINES: Readonly<
  Record<CloudSpeechFallbackReason, string>
> = {
  unfunded: "I'm out of credits, so I'm using the standard voice.",
  policy_blocked:
    "Your organization doesn't allow this voice, so I'm using the standard one.",
  // Also a rate limit or a refused owner claim: the voice service said no.
  unavailable:
    "I couldn't reach the voice service, so I'm using the standard voice.",
};
const HOME_SEND_BLOCKED_LINE =
  "I couldn't start a chat for that. Check Home, then say it again.";

/**
 * One voice session, from a paired phone or this computer's voice mode: the
 * media (a hidden window holding the phone's peer connection, or the app
 * window's microphone), the speech workers, the conversation and the
 * handoffs it follows. Everything it holds lives in memory and is dropped
 * when it ends.
 */
export class VoiceCall {
  readonly expiresAt: number;
  /**
   * The core voice session's ID: minted here, never the phone's call ID, so
   * a phone can't name another call's session (CAN-8781).
   */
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
  /** The chat it talks to (voice mode: null on Home until a chat opens). */
  private target: VoiceChatTarget | null;
  /** Voice mode on Home: when the turn that starts its chat was heard. */
  private homeTurnAt: number | null = null;
  /** Voice mode on Home: that turn, to follow once its chat opens. */
  private homeTurnText: string | null = null;
  /** Voice mode: looking for Home's turn in the chat it opened. */
  private homeFollow: NodeJS.Timeout | null = null;
  /**
   * Voice mode on Home: settles the first turn's reply once the window says
   * how Home's send went (CAN-8638).
   */
  private homeSendWaiter: ((outcome: VoiceHomeSendOutcome) => void) | null =
    null;
  /** The handoffs it follows, by handoff ID: their checks and turn-end listener. */
  private readonly following = new Map<
    string,
    { readonly timer: NodeJS.Timeout; readonly offTurnEnded: () => void }
  >();
  /** What the call's speech is billed as: voice mode or a call. */
  private surface: VoiceSpeechSurface = 'call';
  private cloud: CallCloudSpeech | null = null;
  /**
   * The cloud voice's fallback notice: its line once the call fell back,
   * the utterance playing it, whether it played to the end, and whether an
   * interruption cut it off so it is said again after the next reply.
   */
  private fallbackLine: string | null = null;
  private fallbackUtterance: string | null = null;
  private fallbackHeard = false;
  private fallbackOwed = false;
  /** When the last partial transcript arrived, for {@link turnTiming}. */
  private lastPartialAt: number | null = null;
  /**
   * Where the turn in progress spent its time, logged once its first
   * phrase's audio is ready: durations only, never what was said.
   */
  private turnTiming: TurnTiming | null = null;
  /** Handoffs' result lines by handoff ID, each logged once its audio is ready. */
  private readonly resultTimings = new Map<string, ResultTiming>();
  /** A phone's greeting while it waits for `begin`, and after; null without one. */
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

  /**
   * Voice mode moves to another chat of the same window: Home's first turn
   * opened one (CAN-8468). Later turns and handoffs use it.
   */
  retarget(target: VoiceChatTarget): void {
    if (this.ended) return;
    const fromHome = this.target === null;
    this.target = target;
    const text = this.homeTurnText;
    const heardAt = this.homeTurnAt;
    this.homeTurnText = null;
    // Home sent the person's first turn as typed text to open this chat:
    // follow its answer like a handoff, so the person hears it. A chat that
    // opens after Home's wait lapsed didn't come from that turn.
    if (
      fromHome &&
      text !== null &&
      heardAt !== null &&
      this.deps.timers.now() - heardAt <= VOICE_MODE_HOME_HANDOVER_MS
    )
      this.followHomeTurn(target, text, heardAt);
  }

  /**
   * Voice mode on Home: the turn that should open a chat opened none within
   * Home's wait (its send failed or was refused). Says so once, since "On
   * it." promised an answer.
   */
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

  /**
   * Voice mode on Home: the window says how Home's send of the first turn
   * went (CAN-8638). The first turn's reply waits for this, so nothing
   * promises an answer before the send started. A blocked send, now or
   * after it started but before a chat opened, says so and makes the next
   * turn Home's first again instead of "the chat's still opening".
   */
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

  /** The reply to Home's first turn, once Home's send started or didn't. */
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
              ? // The answer follows once the chat's agent replies.
                HOME_SEND_STARTED_LINE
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

  /** The call's chat, for the service. */
  get chatTarget(): VoiceChatTarget | null {
    return this.target;
  }

  onEnded(listener: (reason: VoiceCallEndReason) => void): void {
    this.endListeners.add(listener);
  }

  /**
   * Brings up media and speech and answers the phone's offer. With
   * `greeting`, the greeting's audio is made while media connects and held
   * until the phone answers ({@link begin}); recognition stays off until
   * then.
   */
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

  /**
   * Desktop voice mode: `endpoint` (an app window) opens this computer's
   * microphone and plays on its speakers. No phone, pairing, signaling,
   * peer connection or relay is involved.
   */
  async startLocal(endpoint: VoiceMediaWindow): Promise<void> {
    const { deps } = this;
    this.surface = 'voice_mode';
    const media = await this.prepare(() => Promise.resolve(endpoint));
    const started = new Promise<void>((resolve, reject) => {
      const timer = deps.timers.setTimeout(
        () => reject(new Error('voice_call_media_timeout')),
        ANSWER_TIMEOUT_MS,
      );
      // A call that ended first (a refused microphone, a closed window)
      // settles the start at once.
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

  /**
   * Holds the media window's speech and synthesizes `text` into it, ahead
   * of the negotiation, so both run while the phone rings.
   */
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

  /** Recognition and the media window's capture, on or off together. */
  private listen(on: boolean): void {
    this.speech?.asr.post({ type: 'listen', on });
    this.media?.send({ type: 'listen', on });
  }

  /**
   * Asks synthesis for one phrase in the call's current epoch, opening with
   * `cue` when the cloud voice speaks it.
   */
  private postSpeech(id: string, text: string, cue?: VoiceDeliveryCue): void {
    // The local voice reads symbols as words for a call's phrases, as it
    // always has; the cloud voice reads the text as written.
    this.speech?.tts.post({
      type: 'speak',
      id,
      text,
      epoch: this.epoch,
      kokoroReadings: true,
      ...(cue === undefined ? {} : { cue }),
    });
  }

  /** The greeting is waiting for the phone's `begin`. */
  private get ringing(): boolean {
    return this.greeting !== null && !this.greeting.begun;
  }

  /**
   * Tells the phone its call can speak, once media is connected and the
   * greeting's audio is held. Once per call.
   */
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

  /**
   * The phone answered: the held greeting plays now, as the call's first
   * phrase, and listening starts. Ignored before `greeting-ready` and after
   * the first.
   */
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
    // Durations only: never the greeting or any audio.
    this.deps.log('Voice call answer timing', {
      greetingHeldMs: (greeting.heldAt ?? now) - greeting.startedAt,
      connectedMs: (greeting.connectedAt ?? now) - greeting.startedAt,
      readyMs: greeting.readyAt - greeting.startedAt,
      beginMs: now - greeting.readyAt,
    });
    // A switch to the standard voice while it rang is said after the
    // greeting.
    if (this.fallbackLine !== null) conversation.announce(this.fallbackLine);
  }

  /** Media, speech workers, conversation, handoff tracking and timers. */
  private async prepare(
    open: () => Promise<VoiceMediaWindow>,
  ): Promise<VoiceMediaWindow> {
    const { deps } = this;
    let media: VoiceMediaWindow;
    let speech: SpeechEngines;
    try {
      // The call can end during either await (a hangup, a replacing start,
      // shutdown); whatever it acquired after that is closed here, since
      // `end()` only closes what it could already see.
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
        // Read per phrase: voice mode can move to another chat.
        chat: () => this.target,
        reply: (command) => speech.tts.post(command),
        onFallback: (reason) => this.cloudFellBack(reason),
      });
      // The first line the person hears shouldn't wait for the connection.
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
          // Voice mode on Home: no chat yet. The window starts one with the
          // first turn; anything said before that chat opens isn't heard.
          if (target === null) {
            // The window sends a turn as Home's first again once its wait
            // for the chat lapses; main uses the same window.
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
            // Home sends this turn; what to say waits for how that went.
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
          // A spoken yes or no is the turn the person just finished.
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
      // A cue is heard only from the cloud voice, until it falls back.
      performsCues: (): boolean =>
        this.cloud !== null && this.fallbackLine === null,
      stopSpeaking: (): void => {
        this.epoch += 1;
        speech.tts.post({ type: 'cancel', epoch: this.epoch });
        this.cloud?.cancel();
        media.send({ type: 'flush', epoch: this.epoch });
        // The fallback notice was cut off: say it again after the next reply.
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
          // The error's name only: messages can carry provider text. The
          // helper's audit entry keeps the full reason.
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
      // The greeting can't be made: no call that only rings, and none that
      // answers silent.
      if (this.greeting?.heldAt === null) {
        this.end('speech_failed');
        return;
      }
      // The standard voice failed to load after a cloud fallback: the call
      // can't speak, as when it fails to load at the start.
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
    // A handoff's result that arrived while the person talked plays once
    // they stop, even when nothing else is said.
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
    // Nothing to mute or stop before the phone answered.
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

  /** A tap answering a handoff the voice agent proposed. */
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
    // The owner (an app window or a phone's bridge) outlives its calls.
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
          // Voice mode opens quietly: the composer already says Listening…,
          // so a spoken greeting only talks over the person's first words.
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

  /**
   * The call switched to the standard voice for the rest of the call: say
   * so once, after the reply in progress.
   */
  private cloudFellBack(reason: CloudSpeechFallbackReason): void {
    if (this.ended || this.fallbackLine !== null) return;
    this.fallbackLine = CLOUD_FALLBACK_LINES[reason];
    this.deps.log('Voice call switched to the standard voice', { reason });
    // Said after the greeting once the phone answers ({@link begin}).
    if (this.ringing) return;
    this.conversation?.announce(this.fallbackLine);
  }

  /**
   * Follows the fallback notice through speech: the phrase that plays it,
   * and, once an interruption cut it off, the next reply, after which it is
   * announced again. It counts as given only once it played to the end.
   */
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
    // After this phrase's reply: the call is speaking by then, so the line
    // waits for its pause.
    queueMicrotask(() => {
      if (!this.ended && !this.fallbackHeard) this.conversation?.announce(line);
    });
  }

  private emit(event: ConversationEvent): void {
    if (event.kind === 'handoff' && event.status === 'sent')
      this.follow(event.handoffId, event.title);
    this.push({ ...event, callId: this.callId });
  }

  /**
   * Voice mode: finds the message Home sent in the chat it opened (the send
   * may still be landing) and follows it through core.
   */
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
      // Checked on every tick, even while a slow read is still out, so a
      // read that never returns still ends in a spoken line.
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
          // Already finished (and spoken) in this session: nothing to follow.
          if (handoff.status !== 'done' && handoff.status !== 'failed')
            this.follow(handoff.handoffId, handoff.title);
        }
      } catch (error) {
        // Counted like a miss; the chat may still be opening. The error's
        // name only: messages can carry chat text.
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

  /**
   * Follows a sent handoff through core until it is done or failed,
   * speaking what changes. Ending the call stops following; it never
   * touches the work.
   */
  private follow(handoffId: string, title: string): void {
    const agent = this.deps.agent;
    const target = this.target;
    if (target === null || this.following.has(handoffId)) return;
    let busy = false;
    /** A turn ended during a check: check again once it settles. */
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
    // The chat's turn ending is checked at once, not at the next interval:
    // a lookup's answer is spoken up to a check sooner.
    const offTurnEnded =
      this.deps.onChatTurnEnded?.(target, () => void poll()) ??
      ((): void => undefined);
    this.following.set(handoffId, { timer, offTurnEnded });
  }

  /** Times the voice agent's reply for the turn in progress. */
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

  /** Notes the phrase whose audio ends a turn's or a result's timeline. */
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
